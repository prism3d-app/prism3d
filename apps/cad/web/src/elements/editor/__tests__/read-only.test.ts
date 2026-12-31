import { afterEach, beforeEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { render } from "lit";
import { OtherEngine, types } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN } from "../../../design/design";
import { FakeLibrary, revision } from "../../../open/__tests__/library";
import { LocalWorker } from "../../../open/__tests__/workers";
import { Editing, type ReadOnly } from "../../../open/editing";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";
import { readOnlyCard } from "../read-only";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

const withEngine = { types, start: async () => new OtherEngine() };
const { fetch: network } = globalThis;
let library: FakeLibrary;

beforeEach(() => {
  library = new FakeLibrary();
  localStorage.clear();
  Object.assign(globalThis, { fetch: (url: string, init: RequestInit) => library.answer(url, init, "maker") });
});

afterEach(() => {
  Object.assign(globalThis, { fetch: network });
});

async function edit() {
  const runtime = library.runtime();
  const origin = { saved: revision, editing: new Editing(runtime) };
  const design = new OpenDesign("Sensor case", EMPTY_DESIGN, origin, () => new LocalWorker(withEngine));
  const editor = Object.assign(new element(), { runtime, design, canSave: true });
  document.body.append(editor);
  await design.opened;
  return { design, editor, view: within(editor) };
}

test("a design that someone else edits can be looked at, exported and downloaded, and nothing more", async () => {
  library.jordanEdits();
  const { design, view } = await edit();
  const message = await view.findByRole("status", { name: "Editing" });
  await within(message).findByRole("heading", { name: "Read only · Jordan Lee is editing Sensor case." });
  expect(message.querySelector("p")?.textContent).toBe(
    "You’re viewing the last saved revision, not Jordan’s unsaved changes.",
  );
  expect(view.getByText("Read only", { exact: true })).toBeTruthy();
  expect(view.queryAllByRole("button").map(({ textContent }) => textContent?.trim())).toEqual([
    "Open…",
    "Hide steps",
    "Measure",
    "More",
    "Manage sizes",
  ]);
  fireEvent.click(view.getByRole("button", { name: "Manage sizes" }));
  const sizes = await view.findByRole("region", { name: "Sizes" });
  expect(within(sizes).getByText("No sizes yet.")).toBeTruthy();
  expect(within(sizes).queryByRole("button", { name: "Add size" })).toBeNull();
  fireEvent.click(within(sizes).getByRole("button", { name: "Close" }));
  const measure = view.getByRole("button", { name: "Measure" });
  fireEvent.click(measure);
  await waitFor(() => expect(measure.getAttribute("aria-pressed")).toBe("true"));
  const download = view.getByRole("link", { name: "Download" });
  expect([download.getAttribute("href"), download.getAttribute("download")]).toEqual([
    "/api/projects/library/p1/revisions/r3/original",
    "Sensor case.cad",
  ]);
  design.close();
});

test("looking around keeps the lock, and nobody else is kept out of a design that is not open", async () => {
  const { design, editor, view } = await edit();
  await waitFor(() => expect(library.holder).toMatchObject({ by: "maker" }));
  expect(view.getByRole("button", { name: "Save revision" })).toBeTruthy();
  let touched = 0;
  const { editing } = design;
  if (editing) editing.touch = () => (touched += 1);
  fireEvent.pointerDown(editor);
  fireEvent.keyDown(editor, { key: "a" });
  expect(touched).toBe(2);
  design.close();
  expect(library.holder).toBeUndefined();
});

const jordan = { by: "jordan", isSelf: false, name: "Jordan Lee" };
const unknown = { ...jordan, name: undefined };
const self = { by: "maker", isSelf: true, name: undefined };
const newer = { ...revision, revisionId: "r4", revision: 4 };

test.each<[ReadOnly, boolean, string, string]>([
  [
    { holder: unknown },
    true,
    "Read only · Someone else is editing Sensor case.",
    "You’re viewing the last saved revision, not their unsaved changes.",
  ],
  [
    { holder: self },
    true,
    "Read only · You’re editing Sensor case in another tab or on another device.",
    "You’re viewing the last saved revision, not your unsaved changes there.",
  ],
  [
    { holder: jordan },
    false,
    "Read only · Jordan Lee is editing Sensor case.",
    "Your changes are kept in this browser. You can save them when Jordan has finished.",
  ],
  [
    { holder: unknown },
    false,
    "Read only · Someone else is editing Sensor case.",
    "Your changes are kept in this browser. You can save them when they have finished.",
  ],
  [
    { holder: self },
    false,
    "Read only · You’re editing Sensor case in another tab or on another device.",
    "Your changes are kept in this browser. You can save them when you’ve finished there.",
  ],
  [{ holder: jordan, finished: { newer } }, true, "Jordan Lee has finished editing.", "Revision 4 is the newest."],
  [
    { holder: unknown, finished: { newer: undefined } },
    true,
    "The other person has finished editing.",
    "Nothing newer was saved.",
  ],
  [{ holder: self, finished: { newer } }, true, "You’ve finished editing elsewhere.", "Revision 4 is the newest."],
])("it says who has it, and what that means here: %#", (readOnly, isSaved, title, detail) => {
  const at = document.createElement("div");
  let asked = 0;
  render(
    readOnlyCard({ name: "Sensor case", isSaved }, readOnly, () => (asked += 1)),
    at,
  );
  expect([at.querySelector("h2")?.textContent, at.querySelector("p")?.textContent]).toEqual([title, detail]);
  at.querySelector("button")?.click();
  expect(asked).toBe(readOnly.finished ? 1 : 0);
});

test("Start editing asks the page for the newest revision", async () => {
  const { design, editor, view } = await edit();
  Object.defineProperty(design.editing, "readOnly", { value: { holder: jordan, finished: { newer } } });
  const asked: unknown[] = [];
  editor.addEventListener("cad-edit", ({ detail }) => asked.push(detail));
  editor.requestUpdate();
  fireEvent.click(await view.findByRole("button", { name: "Start editing" }));
  expect(asked).toEqual([newer]);
  design.close();
});
