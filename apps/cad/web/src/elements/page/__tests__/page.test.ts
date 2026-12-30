import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { EMPTY_DESIGN } from "../../../design/design";
import { freshStorage } from "../../../drafts/__tests__/fresh";
import { type Draft, keepDraft, listDrafts } from "../../../drafts/drafts";
import type { Engine } from "../../../engine/engine";
import { OcctEngine } from "../../../engine/occt";
import { FakeLibrary } from "../../../open/__tests__/library";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { settled } from "../../../open/settled";
import { forged, saved } from "../../../package/__tests__/fixtures";
import { fixture as stepFile } from "../../../step/__tests__/fixtures";
import { element } from "../page";

customElements.get("cad-page") ?? customElements.define("cad-page", element);

const { Worker } = globalThis;
let workers: LocalWorker[] = [];
let runtime: BrowserRuntime;
let onStart: () => void;
let startEngine: () => Promise<Engine>;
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
  freshStorage();
  workers = [];
  onStart = () => undefined;
  startEngine = () => Promise.reject(new Error("No engine"));
  place = async (tag) => standIn(tag);
  class Started extends LocalWorker {
    constructor() {
      super({ start: () => startEngine() });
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
  runtime.setSession({ epoch: 1, access: maker, remembered: true });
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

async function choose(name: string, content: Blob, key = "status") {
  const heading = await screen.findByRole("heading", { name: "cad-start" });
  const file = new File([content], name);
  heading.dispatchEvent(new CustomEvent("cad-file", { bubbles: true, detail: file }));
  return () => Reflect.get(heading.parentElement ?? {}, key);
}

async function chooseStep() {
  const bytes = await stepFile("inch-block").bytes();
  return choose("Gauge.STP", new Blob([bytes]), "stepImport");
}

async function solidEngine() {
  const wasm = Bun.file(new URL(import.meta.resolve("occt-wasm/dist/occt-wasm.wasm")));
  return OcctEngine.start(await wasm.arrayBuffer());
}

test("Edit on top hands the inspected STEP worker to the editor as its new design", async () => {
  const page = visit();
  startEngine = solidEngine;
  const phase = await chooseStep();
  expect(phase()).toEqual({ phase: "reading", name: "Gauge.STP" });
  await waitFor(() => expect(phase()).toMatchObject({ phase: "inspected", inspection: { units: ["inch"] } }));
  expect(runtime.openWork.sessions).toEqual([]);
  page.dispatchEvent(new Event("cad-step-accept"));
  await screen.findByRole("heading", { name: "cad-editor" });
  const open = runtime.openWork.find((one) => one instanceof OpenDesign);
  expect(open?.name).toBe("Gauge");
  expect(open?.isOwnDesign).toBe(false);
  expect(open?.isFromDevice).toBe(true);
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([false]);
  if (!open) throw new Error("Expected the imported design");
  await settled(open);
});

test("leaving CAD while the STEP engine starts dismisses the read and cancels its worker", async () => {
  const pending = Promise.withResolvers<Engine>();
  startEngine = () => pending.promise;
  const page = visit();
  const phase = await chooseStep();
  expect(phase()).toEqual({ phase: "reading", name: "Gauge.STP" });
  page.remove();
  pending.resolve(await solidEngine());
  await pending.promise;
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true]);
  expect(runtime.openWork.sessions).toEqual([]);
});

test("a profile change clears STEP inspection, including if the old action is delivered later", async () => {
  const page = visit();
  startEngine = solidEngine;
  const phase = await chooseStep();
  await waitFor(() => expect(phase()).toMatchObject({ phase: "inspected" }));
  runtime.setSession({ epoch: 2, access: { ...maker, profile: "different-maker" } });
  page.dispatchEvent(new Event("cad-step-accept"));
  expect(phase()).toBeUndefined();
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true]);
  expect(runtime.openWork.sessions).toEqual([]);
});

test("an unavailable STEP engine offers a new choice without becoming open work", async () => {
  visit();
  const phase = await chooseStep();
  await waitFor(() => expect(phase()).toEqual({ phase: "refused", name: "Gauge.STP", reason: "failed" }));
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true]);
  expect(runtime.openWork.sessions).toEqual([]);
});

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
  fileId: "f1",
  revisionId: "r3",
  revision: 3,
  fileName: "Case.cad",
};
const maker = { role: "user", profile: "maker", version: 1, printer_ids: null } as const;

async function chooseSaved(answer: () => Promise<Response>) {
  const asked = Promise.withResolvers<void>();
  library = () => {
    asked.resolve();
    return answer();
  };
  visit();
  const heading = await screen.findByRole("heading", { name: "cad-start" });
  heading.dispatchEvent(new CustomEvent("cad-saved", { bubbles: true, detail: revision }));
  await asked.promise;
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

test("a linked revision waits for permission to close another open design", async () => {
  const previous = visit();
  await startBlank();
  previous.remove();
  const resolver = document.createElement("div");
  place = async (tag) => (tag === "projects-open-revision" ? resolver : standIn(tag));
  const file = await saved();
  library = async () => new Response(file);
  history.replaceState(null, "", "/workspace/cad?project=p1&file=f1&revision=r3");
  visit();
  const open = await screen.findByRole("button", { name: "Close and open revision" });
  expect(resolver.isConnected).toBe(false);
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([false]);
  fireEvent.click(open);
  await waitFor(() => expect(resolver.isConnected).toBe(true));
  resolver.dispatchEvent(new CustomEvent("projects-file-chosen", { detail: revision }));
  await screen.findByRole("heading", { name: "cad-editor" });
  expect(runtime.openWork.sessions).toMatchObject([{ saved: revision }]);
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true, false]);
});

test.each(["original", "worker"])("leaving during a linked CAD %s does not publish that design", async (stage) => {
  history.replaceState(null, "", "/workspace/cad?project=p1&file=f1&revision=r3");
  const resolver = document.createElement("div");
  place = async (tag) => (tag === "projects-open-revision" ? resolver : standIn(tag));
  const reading = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Response>();
  const file = await saved();
  library = () => {
    reading.resolve();
    return late.promise;
  };
  const page = visit();
  await waitFor(() => expect(resolver.isConnected).toBe(true));
  if (stage === "worker") onStart = () => queueMicrotask(() => page.remove());
  resolver.dispatchEvent(new CustomEvent("projects-file-chosen", { detail: revision }));
  await reading.promise;
  if (stage === "original") page.remove();
  late.resolve(new Response(file));
  if (stage === "worker") await waitFor(() => expect(workers.map(({ isEnded }) => isEnded)).toEqual([true]));
  else await new Promise<void>((resolve) => setImmediate(resolve));
  expect(runtime.openWork.sessions).toEqual([]);
  if (stage === "original") expect(workers).toEqual([]);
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

const guide: Draft = { id: "a", profile: "maker", name: "Cable guide", editedAt: 1, writer: "w", stamp: "s" };

async function askFor(event: "cad-draft" | "cad-discard", detail = guide) {
  visit();
  const heading = await screen.findByRole("heading", { name: "cad-start" });
  heading.dispatchEvent(new CustomEvent(event, { bubbles: true, detail }));
  return () => Reflect.get(heading.parentElement ?? {}, "status");
}

const addSize = { type: "parameter.add", name: "wall", kind: "length", value: "2 mm" };

function openDesign() {
  const design = runtime.openWork.find((session): session is OpenDesign => session instanceof OpenDesign);
  if (!design) throw new Error("No design is open");
  return design;
}

test("a changed blank design is kept for the profile that made it, also after signing out", async () => {
  visit();
  await startBlank();
  await openDesign().opened;
  void openDesign().run(addSize);
  runtime.openWork.end();
  await waitFor(async () => expect(await listDrafts("maker")).toMatchObject([{ name: "Untitled design" }]));
  expect(await listDrafts("someone-else")).toEqual([]);
});

test("a shared browser keeps edits only in the worker and can still pack them for Library", async () => {
  await keepDraft(guide, await saved(), "x");
  runtime.setSession({ epoch: 1, access: maker });
  const status = await askFor("cad-draft");
  await waitFor(() => expect(status()).toMatchObject({ reason: "discarded" }));
  await startBlank();
  const design = openDesign();
  await design.opened;
  expect(await design.run(addSize)).toMatchObject({ ok: true });
  expect(design.isUnkept).toBe(true);
  expect(await settled(design)).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Open…" }));
  await screen.findByRole("alertdialog", { name: "Close Untitled design?" });
  expect(screen.getByText(/Your changes are only in this tab/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  const file = await design.pack();
  expect(file).toBeInstanceOf(Blob);
  if (!file) throw new Error("No Library package");
  design.setSaved(revision, file);
  expect(design.isSaved).toBe(true);
  expect(await settled(design)).toBe(true);
  runtime.openWork.end();
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true]);
  expect(await listDrafts("maker")).toEqual([guide]);
});

test("an unsaved design opens again under its own name", async () => {
  await keepDraft(guide, await saved(), "x");
  await askFor("cad-draft");
  await screen.findByRole("heading", { name: "cad-editor" });
  expect(document.title).toBe("Cable guide · CAD");
});

test("only the ending of a file is left out of the name, and not of an unsaved design", async () => {
  const named = { ...guide, name: "Guide.cad" };
  await keepDraft(named, await saved(), "x");
  await askFor("cad-draft", named);
  await screen.findByRole("heading", { name: "cad-editor" });
  expect(document.title).toBe("Guide.cad · CAD");
});

test("an unsaved design that is gone says so", async () => {
  const status = await askFor("cad-draft");
  await waitFor(() => expect(status()).toEqual({ name: "Cable guide", isDraft: true, reason: "discarded" }));
});

test("an unsaved design that the browser cannot read says so", async () => {
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  Object.assign(globalThis, { indexedDB: undefined });
  const status = await askFor("cad-draft");
  await waitFor(() => expect(status()).toMatchObject({ reason: "failed" }));
  log.mockRestore();
});

test("Discard asks first, Cancel keeps the design, and going ahead deletes it", async () => {
  await keepDraft(guide, await saved(), "x");
  await askFor("cad-discard");
  const prompt = await screen.findByRole("alertdialog", { name: "Discard Cable guide?" });
  expect(prompt.querySelector("[autofocus]")?.textContent).toBe("Cancel");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryAllByRole("alertdialog").length).toBe(0));
  expect(await listDrafts("maker")).toHaveLength(1);
  screen
    .getByRole("heading", { name: "cad-start" })
    .dispatchEvent(new CustomEvent("cad-discard", { bubbles: true, detail: guide }));
  fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
  await waitFor(async () => expect(await listDrafts("maker")).toEqual([]));
});

const changed: Draft = { ...guide, name: "Case", editedAt: Date.now(), saved: revision };

async function keepChanges(draft = changed) {
  await keepDraft(draft, await saved(), "x");
  runtime.setSession({ epoch: 1, access: maker, remembered: true });
}

const question = () => screen.findByRole("alertdialog", { name: "Resume your changes?" });

test("CAD offers to go on with changes to a design in Library, and they are still changes to it", async () => {
  await keepChanges({ ...guide, id: "older", saved: { ...revision, revision: 1 } });
  await keepChanges();
  visit();
  const asked = await question();
  expect([...asked.querySelectorAll("p")].map(({ textContent }) => textContent)).toEqual([
    "Case.cad · Revision 3",
    expect.stringMatching(/^Weather station · Edited at \d/),
    "Your changes were kept in this browser.",
  ]);
  expect(asked.querySelector("[autofocus]")?.textContent).toBe("Resume editing");
  fireEvent.click(screen.getByRole("button", { name: "Resume editing" }));
  await screen.findByRole("heading", { name: "cad-editor" });
  expect(document.title).toBe("Case · CAD");
  expect([openDesign().saved, openDesign().isSaved]).toEqual([revision, false]);
});

test("Not now keeps the changes, and CAD does not ask again until it is loaded again", async () => {
  await keepChanges();
  const page = visit();
  await question();
  fireEvent.click(screen.getByRole("button", { name: "Not now" }));
  page.remove();
  visit();
  await startBlank();
  fireEvent.click(screen.getByRole("button", { name: "Open…" }));
  await screen.findByRole("heading", { name: "cad-start" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryAllByRole("alertdialog").length).toBe(0);
  expect(await listDrafts("maker")).toHaveLength(1);
});

test("a new design is not offered, because it is in the list", async () => {
  await keepChanges(guide);
  visit();
  await screen.findByRole("heading", { name: "cad-start" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryAllByRole("alertdialog").length).toBe(0);
});

test("the revision that was changed asks about the changes, and Not now opens it as it is in Library", async () => {
  visit();
  await keepChanges();
  const file = await saved();
  library = async () => new Response(file);
  const choose = async (saved: object) =>
    (await screen.findByRole("heading", { name: "cad-start" })).dispatchEvent(
      new CustomEvent("cad-saved", { bubbles: true, detail: saved }),
    );
  await choose(revision);
  await question();
  expect(runtime.openWork.sessions).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Not now" }));
  await screen.findByRole("heading", { name: "cad-editor" });
  expect(openDesign().isSaved).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Open…" }));
  await choose({ ...revision, revisionId: "r4", revision: 4 });
  await screen.findByRole("heading", { name: "cad-editor" });
  expect(openDesign().saved?.revision).toBe(4);
});

test("discarding changes says that the revision stays", async () => {
  await askFor("cad-discard", changed);
  await screen.findByRole("alertdialog", { name: "Discard your changes to Case?" });
  expect(screen.getByText(/Revision 3 stays in Library/)).toBeTruthy();
});

test("changes that the browser cannot list do not stop CAD", async () => {
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  Object.assign(globalThis, { indexedDB: undefined });
  const file = await saved();
  await chooseSaved(async () => new Response(file));
  await screen.findByRole("heading", { name: "cad-editor" });
  expect(log).toHaveBeenCalled();
  log.mockRestore();
});

test("the question goes away with the page", async () => {
  await askFor("cad-discard");
  await screen.findByRole("alertdialog");
  document.querySelector("cad-page")?.remove();
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("Open… asks before it loses changes that the browser could not keep", async () => {
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  Object.assign(globalThis, { indexedDB: undefined });
  visit();
  await startBlank();
  await openDesign().opened;
  await openDesign().run(addSize);
  await waitFor(() => expect(openDesign().isAtRisk).toBe(true));
  fireEvent.click(screen.getByRole("button", { name: "Open…" }));
  await screen.findByRole("alertdialog", { name: "Close Untitled design?" });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(runtime.openWork.sessions).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Open…" }));
  fireEvent.click(await screen.findByRole("button", { name: "Close design" }));
  await screen.findByRole("heading", { name: "cad-start" });
  expect(runtime.openWork.sessions).toEqual([]);
  log.mockRestore();
});

test("Open… waits for the last change, and asks when that cannot be kept", async () => {
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  visit();
  await startBlank();
  await openDesign().opened;
  void openDesign().run(addSize);
  Object.assign(globalThis, { indexedDB: undefined });
  const button = screen.getByRole("button", { name: "Open…" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(runtime.openWork.sessions).toHaveLength(1);
  await screen.findByRole("alertdialog", { name: "Close Untitled design?" });
  expect(runtime.openWork.sessions).toHaveLength(1);
  log.mockRestore();
});

test("a design that closes while its last change is awaited asks nothing", async () => {
  visit();
  await startBlank();
  const design = openDesign();
  await design.opened;
  void design.run(addSize);
  fireEvent.click(screen.getByRole("button", { name: "Open…" }));
  document.querySelector("cad-page")?.remove();
  expect(await settled(design)).toBe(true);
  expect(runtime.openWork.sessions).toEqual([design]);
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

test("Start editing opens what is newest, and goes on from the person's own changes when there are any", async () => {
  const { fetch: network } = globalThis;
  localStorage.clear();
  const locks = new FakeLibrary();
  const file = await saved({ design: EMPTY_DESIGN });
  Object.assign(globalThis, { fetch: (url: string, init: RequestInit) => locks.answer(url, init, "maker") });
  const page = new element();
  page.runtime = runtime = locks.runtime("maker", {
    fetch: (url, init) =>
      url.endsWith("/original") ? Promise.resolve(new Response(file)) : locks.answer(url, init, "maker"),
    placeElement: (_, tag) => place(tag),
  });
  locks.jordanEdits();
  document.body.append(page);
  const start = await screen.findByRole("heading", { name: "cad-start" });
  start.dispatchEvent(new CustomEvent("cad-saved", { bubbles: true, detail: revision }));
  const ask = async (detail?: object) =>
    (await screen.findByRole("heading", { name: "cad-editor" })).dispatchEvent(
      new CustomEvent("cad-edit", { bubbles: true, detail }),
    );
  await screen.findByRole("heading", { name: "cad-editor" });
  await waitFor(() => expect(openDesign().editing?.readOnly).toBeDefined());
  locks.holder = undefined;
  await ask({ ...revision, revisionId: "r4", revision: 4 });
  await waitFor(() => expect(openDesign().saved?.revision).toBe(4));
  await waitFor(() => expect(locks.holder).toMatchObject({ by: "maker" }));
  await openDesign().run(addSize);
  const changed = openDesign();
  await waitFor(() => expect(changed.isSaved).toBe(false));
  await ask({ ...revision, revisionId: "r5", revision: 5 });
  expect(openDesign()).toBe(changed);
  await settled(changed);
  runtime.openWork.end();
  expect(locks.holder).toBeUndefined();
  Object.assign(globalThis, { fetch: network });
});
