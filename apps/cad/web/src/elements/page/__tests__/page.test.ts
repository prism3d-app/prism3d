import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { LocalWorker } from "../../../open/__tests__/workers";
import { forged, saved } from "../../../package/__tests__/fixtures";
import { element } from "../page";

customElements.define("cad-page", element);

const { Worker } = globalThis;
let workers: LocalWorker[] = [];
let runtime: BrowserRuntime;
let place: (tag: string) => Promise<HTMLElement>;

/** Only what the page needs of its two screens. */
function standIn(tag: string) {
  const placed = document.createElement("div");
  const [name, event] = tag === "cad-start" ? ["Blank design", "cad-blank"] : ["Open…", "cad-close"];
  const button = Object.assign(document.createElement("button"), { textContent: name });
  button.addEventListener("click", () => placed.dispatchEvent(new CustomEvent(event, { bubbles: true })));
  const heading = Object.assign(document.createElement("h1"), { textContent: tag, tabIndex: -1 });
  placed.append(heading, button);
  return placed;
}

beforeEach(() => {
  workers = [];
  place = async (tag) => standIn(tag);
  class Started extends LocalWorker {
    constructor() {
      super();
      workers.push(this);
    }
  }
  Object.assign(globalThis, { Worker: Started });
  runtime = new BrowserRuntime({
    installed: [{ id: "cad", apiBase: "/api/cad/" }],
    placeElement: (_, tag) => place(tag),
  });
  runtime.setSession({ epoch: 1, access: { role: "guest" } });
});

afterEach(() => {
  runtime.openWork.end();
  Object.assign(globalThis, { Worker });
});

function visit() {
  const page = new element();
  page.runtime = runtime;
  document.body.append(page);
  return page;
}

async function startBlank() {
  const button = await screen.findByRole("button", { name: "Blank design" });
  button.focus();
  fireEvent.click(button);
  await screen.findByRole("heading", { name: "cad-editor" });
}

test("Blank design opens the editor, and Open… closes the design", async () => {
  visit();
  expect(workers).toHaveLength(0);
  await startBlank();
  expect(document.title).toBe("Untitled design · CAD");
  await waitFor(() => expect(document.activeElement?.textContent).toBe("cad-editor"));
  expect(runtime.openWork.sessions.map(({ name, address }) => [name, address])).toEqual([
    ["Untitled design", "/workspace/cad"],
  ]);
  fireEvent.click(screen.getByRole("button", { name: "Open…" }));
  await screen.findByRole("heading", { name: "cad-start" });
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true]);
  expect(document.title).toBe("CAD");
});

test("a design keeps running while the page is away, and the next visit shows the same one", async () => {
  const page = visit();
  await startBlank();
  page.remove();
  visit();
  await screen.findByRole("heading", { name: "cad-editor" });
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([false]);
});

test("the same screen is still there when the host puts the page back", async () => {
  const page = visit();
  const heading = await screen.findByRole("heading", { name: "cad-start" });
  page.remove();
  document.body.append(page);
  await page.updateComplete;
  expect(screen.getByRole("heading", { name: "cad-start" })).toBe(heading);
});

test("a screen that arrives after the page is gone is not shown", async () => {
  const late = Promise.withResolvers<HTMLElement>();
  place = () => late.promise;
  const page = visit();
  page.remove();
  late.resolve(standIn("cad-start"));
  await late.promise;
  await page.updateComplete;
  expect(page.children).toHaveLength(0);
});

test("Try again loads a screen that failed", async () => {
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  place = () => Promise.reject(new Error("Offline"));
  visit();
  const again = await screen.findByRole("button", { name: "Try again" });
  expect(screen.getByRole("alert")).toBeTruthy();
  place = async (tag) => standIn(tag);
  fireEvent.click(again);
  await screen.findByRole("heading", { name: "cad-start" });
  log.mockRestore();
});

async function choose(name: string, content: Blob) {
  const heading = await screen.findByRole("heading", { name: "cad-start" });
  const file = new File([content], name);
  heading.dispatchEvent(new CustomEvent("cad-file", { bubbles: true, detail: file }));
  return () => Reflect.get(heading.parentElement ?? {}, "status");
}

test("a file from this device opens in the editor under its own name", async () => {
  visit();
  await choose("Sensor case.CAD", await saved());
  await screen.findByRole("heading", { name: "cad-editor" });
  expect(document.title).toBe("Sensor case · CAD");
});

test("a file that cannot be opened stays on the start screen with the reason", async () => {
  visit();
  const status = await choose("Model.cad", await forged({ "3D/3dmodel.model": "<model/>" }));
  expect(status()).toEqual({ name: "Model.cad" });
  await waitFor(() => expect(status()).toEqual({ name: "Model.cad", reason: "not-a-design" }));
  expect(runtime.openWork.sessions).toEqual([]);
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true]);
});

test("a file that opens after another design did is closed again", async () => {
  visit();
  await choose("Late.cad", await saved());
  await startBlank();
  await waitFor(() => expect(workers.map(({ isEnded }) => isEnded)).toEqual([true, false]));
  expect(runtime.openWork.sessions.map(({ name }) => name)).toEqual(["Untitled design"]);
});
