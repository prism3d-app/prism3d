import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { LocalWorker } from "../../../open/__tests__/workers";
import { forged, saved } from "../../../package/__tests__/fixtures";
import { element } from "../page";

customElements.define("cad-page", element);

const { Worker } = globalThis;
let workers: LocalWorker[] = [];
let runtime: BrowserRuntime;
let onStart: () => void;
let library: () => Promise<Response>;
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
  onStart = () => undefined;
  place = async (tag) => standIn(tag);
  class Started extends LocalWorker {
    constructor() {
      super();
      workers.push(this);
      onStart();
    }
  }
  Object.assign(globalThis, { Worker: Started });
  runtime = new BrowserRuntime({
    installed: ["cad", "projects"].map((id) => ({ id, apiBase: `/api/${id}/` })),
    fetch: () => library(),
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

const revision = {
  projectId: "p1",
  projectTitle: "Weather station",
  revisionId: "r3",
  revision: 3,
  fileName: "Case.cad",
};
const maker = { role: "member", profile: "maker", version: 1, printer_ids: null } as const;

async function chooseSaved(answer: () => Promise<Response>) {
  library = answer;
  visit();
  const heading = await screen.findByRole("heading", { name: "cad-start" });
  heading.dispatchEvent(new CustomEvent("cad-saved", { bubbles: true, detail: revision }));
  return () => Reflect.get(heading.parentElement ?? {}, "status");
}

test("a design from Library opens in the editor and keeps its project and revision", async () => {
  const file = await saved();
  const status = await chooseSaved(async () => new Response(file));
  expect(status()).toEqual({ name: "Case.cad", saved: revision });
  await screen.findByRole("heading", { name: "cad-editor" });
  expect(document.title).toBe("Case · CAD");
  expect(runtime.openWork.sessions).toMatchObject([{ saved: revision }]);
});

test("a damaged design from Library stays on the start screen as one that can be downloaded", async () => {
  const status = await chooseSaved(async () => new Response("PK but not really"));
  await waitFor(() => expect(status()).toMatchObject({ saved: revision, reason: expect.any(String) }));
  expect(runtime.openWork.sessions).toEqual([]);
});

test("a design that Library does not give says why and starts no worker", async () => {
  const status = await chooseSaved(async () => new Response(null, { status: 404 }));
  await waitFor(() => expect(status()).toEqual({ name: "Case.cad", saved: revision, reason: "missing" }));
  expect(workers).toEqual([]);
});

test("a design that arrives after someone else signed in is never shown", async () => {
  runtime.setSession({ epoch: 1, access: maker });
  const file = await saved();
  const late = Promise.withResolvers<Response>();
  const status = await chooseSaved(() => late.promise);
  runtime.setSession({ epoch: 1, access: { ...maker, profile: "someone-else" } });
  late.resolve(new Response(file));
  await waitFor(() => expect(status()).toBeUndefined());
  expect(runtime.openWork.sessions).toEqual([]);
  expect(workers).toEqual([]);
});

test("a design that is in the worker when someone else signs in is closed", async () => {
  runtime.setSession({ epoch: 1, access: maker });
  onStart = () => runtime.setSession({ epoch: 1, access: { ...maker, profile: "someone-else" } });
  const file = await saved();
  const status = await chooseSaved(async () => new Response(file));
  await waitFor(() => expect(workers.map(({ isEnded }) => isEnded)).toEqual([true]));
  expect(status()).toBeUndefined();
  expect(runtime.openWork.sessions).toEqual([]);
});

test("a design that is in the worker when access is lost is closed, and is not there after signing in again", async () => {
  runtime.setSession({ epoch: 1, access: maker });
  onStart = () => {
    runtime.setSession(null);
    runtime.openWork.end();
  };
  const file = await saved();
  await chooseSaved(async () => new Response(file));
  await waitFor(() => expect(workers.map(({ isEnded }) => isEnded)).toEqual([true]));
  runtime.setSession({ epoch: 1, access: maker });
  expect(runtime.openWork.sessions).toEqual([]);
});

describe("in a window as narrow as a phone", () => {
  const dom: unknown = Reflect.get(window, "happyDOM");
  const { innerWidth } = window;

  function resize(width: number) {
    if (!dom || typeof dom !== "object" || !("setViewport" in dom) || typeof dom.setViewport !== "function") {
      throw new Error("Expected Happy DOM viewport controls");
    }
    dom.setViewport({ width });
  }

  afterEach(() => resize(innerWidth));

  test("CAD loads nothing and offers Library, until the window is wider", async () => {
    const placed: string[] = [];
    place = async (tag) => {
      placed.push(tag);
      return standIn(tag);
    };
    resize(719);
    const page = visit();
    await screen.findByRole("heading", { name: "Use a wider screen" });
    expect(screen.getByRole("link", { name: "Go to Library" }).getAttribute("href")).toBe("/workspace/library");
    expect([placed, workers, page.hasAttribute("data-fill")]).toEqual([[], [], false]);
    // Happy DOM reports a change only after it has reported the first match.
    resize(718);
    resize(720);
    await screen.findByRole("heading", { name: "cad-start" });
    expect(screen.queryByRole("link", { name: "Go to Library" })).toBeNull();
    expect(page.hasAttribute("data-fill")).toBe(true);
  });

  test("an open design keeps running and is there again afterwards", async () => {
    visit();
    await startBlank();
    const editor = screen.getByRole("heading", { name: "cad-editor" });
    resize(390);
    await screen.findByRole("heading", { name: "Use a wider screen" });
    expect(editor.isConnected).toBe(false);
    resize(innerWidth);
    await waitFor(() => expect(editor.isConnected).toBe(true));
    expect(workers.map(({ isEnded }) => isEnded)).toEqual([false]);
  });

  test("a design closed meanwhile gives way to the start screen", async () => {
    visit();
    await startBlank();
    resize(390);
    runtime.openWork.end();
    await screen.findByRole("heading", { name: "Use a wider screen" });
    expect(screen.queryByRole("heading", { name: "cad-start" })).toBeNull();
    resize(innerWidth);
    await screen.findByRole("heading", { name: "cad-start" });
  });
});
