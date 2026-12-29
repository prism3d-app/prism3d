import { expect, spyOn, test } from "bun:test";
import { BrowserRuntime, type RuntimeOptions } from "@prism3d/shared/runtime";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { element } from "../start";

customElements.define("cad-start", element);

const saved = {
  projectId: "p 1",
  projectTitle: "Weather station",
  fileId: "f1",
  revisionId: "r3",
  revision: 3,
  fileName: "Case.cad",
};

/** Only what the start screen needs of the chooser. */
const chooser = async () => Object.assign(document.createElement("div"), { role: "dialog" });

function installed(placeElement: RuntimeOptions["placeElement"] = chooser) {
  return new BrowserRuntime({
    installed: ["cad", "projects"].map((id) => ({ id, apiBase: `/api/${id}/` })),
    ingressPath: "/ingress/one",
    placeElement,
  });
}

const alone = new BrowserRuntime({ installed: [{ id: "cad", apiBase: "/api/cad/" }] });

async function open(
  given: Partial<Pick<InstanceType<typeof element>, "status" | "stepImport" | "isSupported" | "runtime">> = {},
) {
  const start = Object.assign(new element(), { runtime: alone }, given);
  document.body.append(start);
  await start.updateComplete;
  const asked: unknown[] = [];
  document.body.addEventListener("cad-blank", () => asked.push("blank"));
  document.body.addEventListener("cad-file", ({ detail }) => asked.push(detail));
  document.body.addEventListener("cad-saved", ({ detail }) => asked.push(detail));
  return { start, view: within(start), asked };
}

const picker = (view: ReturnType<typeof within>) => view.getByLabelText("CAD design");
const names = (view: ReturnType<typeof within>) =>
  view.queryAllByRole("button").map(({ textContent }: HTMLElement) => textContent);

test("Blank design asks the page for one", async () => {
  const { view, asked } = await open();
  fireEvent.click(view.getByRole("button", { name: "Blank design" }));
  expect(asked).toEqual(["blank"]);
});

test("From this device opens the browser's picker, and gives the page the file chosen in it", async () => {
  const { view, asked } = await open();
  let opened = 0;
  picker(view).addEventListener("click", () => {
    opened += 1;
  });
  fireEvent.click(view.getByRole("button", { name: "From this device" }));
  expect(opened).toBe(1);
  const file = new File([], "Case.cad");
  Object.defineProperty(picker(view), "files", { value: [file] });
  fireEvent.change(picker(view));
  expect(asked).toEqual([file]);
});

test("closing the picker without a file asks for nothing", async () => {
  const { view, asked } = await open();
  fireEvent.change(picker(view));
  expect(asked).toEqual([]);
});

test("while a file opens nothing else can be started", async () => {
  const { view } = await open({ status: { name: "Case.cad" } });
  expect(view.getByRole("progressbar", { name: /Case.cad/ })).toBeTruthy();
  expect(names(view)).toEqual([]);
  expect(document.activeElement?.localName).toBe("h2");
});

test("while STEP is being read, Escape asks to cancel and focus returns to the picker", async () => {
  const { start, view } = await open({ stepImport: { phase: "reading", name: "Case.stp" } });
  const asked: string[] = [];
  start.addEventListener("cad-step-cancel", ({ type }) => asked.push(type));
  const progress = view.getByRole("progressbar", { name: "Reading Case.stp" });
  expect(progress.getAttribute("value")).toBeNull();
  expect(names(view)).toEqual(["Cancel"]);
  const heading = view.getByRole("heading", { level: 2 });
  expect(document.activeElement).toBe(heading);
  fireEvent.keyDown(heading, { key: "Tab" });
  expect(asked).toEqual([]);
  fireEvent.keyDown(heading, { key: "Escape" });
  expect(asked).toEqual(["cad-step-cancel"]);
  start.stepImport = undefined;
  await start.updateComplete;
  expect(document.activeElement).toBe(view.getByRole("button", { name: "From this device" }));
});

test.each([
  { units: ["cm", "inch"], declared: "mixed", parts: ["Case", "Lid", "Latch", "Clip"] },
  { units: [], declared: "unknown", parts: [null] },
  { units: ["mm"], declared: "mm", parts: ["Case"] },
])(
  "STEP shows the measured size and $declared unit status before offering editing",
  async ({ units, declared, parts }) => {
    const inspection = { units, sizeMm: [25.4, 50.8, 76.2], names: parts } as const;
    const { start, view } = await open({ stepImport: { phase: "inspected", name: "Case.stp", inspection } });
    const primary = view.getByRole("button", { name: "Edit on top" });
    expect(document.activeElement).toBe(primary);
    expect(start.querySelector(`[data-step-units="${declared}"]`)?.localName).toBe("dd");
    expect(start.querySelector("[data-step-size]")?.textContent).toBe("25.4 × 50.8 × 76.2 mm");
    expect(start.querySelector("[data-step-parts]")?.getAttribute("data-step-parts")).toBe(String(parts.length));
    const asked: string[] = [];
    start.addEventListener("cad-step-accept", ({ type }) => asked.push(type));
    fireEvent.click(primary);
    expect(asked).toEqual(["cad-step-accept"]);
  },
);

test.each(["damaged", "no-solids", "failed"] as const)(
  "STEP refusal as %s offers recovery, not editing",
  async (reason) => {
    const { start, view } = await open({ stepImport: { phase: "refused", name: "Case.stp", reason } });
    expect(view.getByRole("alert").getAttribute("data-error")).toBe(reason);
    expect(view.queryByRole("button", { name: "Edit on top" })).toBeNull();
    const choose = view.getByRole("button", { name: "Choose another file" });
    expect(document.activeElement).toBe(choose);
    const asked: string[] = [];
    start.addEventListener("cad-step-cancel", ({ type }) => asked.push(type));
    fireEvent.click(view.getByRole("button", { name: "Back to start" }));
    expect(asked).toEqual(["cad-step-cancel"]);
  },
);

test.each(["damaged", "not-a-design", "too-large", "failed"] as const)(
  "a file refused as %s says so and offers another",
  async (reason) => {
    const { view } = await open({ status: { name: "Case.cad", reason } });
    expect(within(view.getByRole("alert")).getByText(/Case.cad/)).toBeTruthy();
    const another = view.getByRole("button", { name: "Choose another file" });
    expect(document.activeElement).toBe(another);
  },
);

test("a browser that cannot run CAD offers only Library, below the ingress path too", async () => {
  document.documentElement.dataset["filamentHost"] = "home-assistant";
  document.documentElement.dataset["ingressPath"] = "/ingress/one";
  const { view } = await open({ isSupported: false });
  expect(names(view)).toEqual([]);
  expect(view.queryByLabelText("CAD design")).toBeNull();
  expect(view.getByRole("link", { name: "Go to Library" }).getAttribute("href")).toBe("/ingress/one/workspace/library");
});

test("Library is offered only when Projects is installed", async () => {
  expect(names((await open()).view)).toEqual(["Blank design", "From this device"]);
  document.body.replaceChildren();
  const { view } = await open({ runtime: installed() });
  expect(view.getByRole("button", { name: "From Library" })).toBeTruthy();
});

test("From Library shows the chooser for CAD designs, and gives the page the one chosen in it", async () => {
  const { view, asked } = await open({ runtime: installed() });
  fireEvent.click(view.getByRole("button", { name: "From Library" }));
  const placed = await view.findByRole("dialog");
  expect(placed).toMatchObject({ choice: { extensions: ["cad"], noun: "CAD design" } });
  expect(names(view)).toEqual([]);
  placed.dispatchEvent(new CustomEvent("projects-file-chosen", { bubbles: true, detail: saved }));
  expect(asked).toEqual([saved]);
});

test("cancelling goes back to the choices, with the focus where it was", async () => {
  const { view } = await open({ runtime: installed() });
  fireEvent.click(view.getByRole("button", { name: "From Library" }));
  const placed = await view.findByRole("dialog");
  placed.dispatchEvent(new CustomEvent("projects-choose-cancel", { bubbles: true }));
  const button = await view.findByRole("button", { name: "From Library" });
  expect(document.activeElement).toBe(button);
});

test("a chooser that cannot load says so and leaves the other choices", async () => {
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  const { view } = await open({ runtime: installed(() => Promise.reject(new Error("Offline"))) });
  fireEvent.click(view.getByRole("button", { name: "From Library" }));
  expect(await view.findByRole("alert")).toBeTruthy();
  expect(view.getByRole("button", { name: "Blank design" })).toBeTruthy();
  log.mockRestore();
});

test("while a design from Library opens, its project and revision are shown", async () => {
  const { view } = await open({ status: { name: "Case.cad", saved } });
  expect(view.getByText("Case.cad / Weather station / Revision 3")).toBeTruthy();
});

test("a damaged design from Library can still be downloaded, and another chosen there", async () => {
  const { start, view } = await open({
    runtime: installed(),
    status: { name: "Case.cad", saved, reason: "damaged" },
  });
  const download = view.getByRole("link", { name: "Download" });
  expect(download.getAttribute("href")).toBe("/ingress/one/api/projects/library/p%201/revisions/r3/original");
  expect(download.getAttribute("download")).toBe("Case.cad");
  fireEvent.click(view.getByRole("button", { name: "Choose another file" }));
  await view.findByRole("dialog");
  await waitFor(() => expect(start.status).toBeUndefined());
});

test("a design that is gone from Library has nothing to download", async () => {
  const { view } = await open({ runtime: installed(), status: { name: "Case.cad", saved, reason: "missing" } });
  expect(view.getByRole("alert")).toBeTruthy();
  expect(view.queryByRole("link", { name: "Download" })).toBeNull();
});
