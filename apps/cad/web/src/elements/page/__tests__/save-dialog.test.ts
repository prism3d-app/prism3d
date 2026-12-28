import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { EMPTY_DESIGN } from "../../../design/design";
import { freshStorage } from "../../../drafts/__tests__/fresh";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../page";

customElements.get("cad-page") ?? customElements.define("cad-page", element);

const { Worker } = globalThis;
const maker = { role: "member", profile: "maker", version: 1, printer_ids: null } as const;
const revision = { projectId: "p1", projectTitle: "Weather station", fileId: "f1", revisionId: "r1", revision: 1 };
let runtime: BrowserRuntime;
let form: () => Promise<HTMLElement>;
let editor: HTMLElement;
let revisions: () => Promise<HTMLElement>;

/** Only what the page uses of the form from Projects. */
function standIn() {
  const placed = document.createElement("div");
  const tell = (type: string, detail?: object) =>
    placed.dispatchEvent(new CustomEvent(type, { bubbles: true, detail }));
  const button = (name: string, act: () => void) => {
    const made = Object.assign(document.createElement("button"), { textContent: name });
    made.addEventListener("click", act);
    return made;
  };
  const cancel = () => tell("projects-save-cancel");
  const save = async () => {
    const file: unknown = await Reflect.get(placed, "give")();
    tell("projects-file-saved", { ...revision, fileName: "Sensor case.cad", file });
  };
  placed.append(
    button("Save to project", () => void save()),
    button("Cancel", cancel),
  );
  return Object.assign(placed, { cancel });
}

beforeEach(async () => {
  freshStorage();
  Object.assign(globalThis, { Worker: LocalWorker });
  form = async () => standIn();
  runtime = new BrowserRuntime({
    installed: ["cad", "projects"].map((id) => ({ id, apiBase: `/api/${id}/` })),
    fetch: () => Promise.reject(new Error("Nothing is read here")),
    placeElement: async (_, tag) => {
      if (tag === "projects-save-file") return form();
      if (tag === "projects-save-revision") return revisions();
      editor = document.createElement("div");
      editor.append(Object.assign(document.createElement("h1"), { textContent: tag, tabIndex: -1 }));
      return editor;
    },
  });
  runtime.setSession({ epoch: 1, access: maker });
});

afterEach(() => {
  runtime.openWork.end();
  Object.assign(globalThis, { Worker });
});

async function visit() {
  const page = Object.assign(new element(), { runtime });
  document.body.append(page);
  await screen.findByRole("heading", { name: "cad-editor" });
  return page;
}

async function openDesign() {
  const design = new OpenDesign("Untitled design", EMPTY_DESIGN, { profile: "maker" });
  await design.opened;
  runtime.openWork.hold(design);
  return { design, page: await visit() };
}

const save = () => editor.dispatchEvent(new CustomEvent("cad-save", { bubbles: true }));
const dialog = () => screen.findByRole("dialog", { name: "Save design" });
const gone = () => waitFor(() => expect(screen.queryAllByRole("dialog").length).toBe(0));

test("the editor can save only when there is a Library and someone is signed in", async () => {
  const { page } = await openDesign();
  expect(editor).toHaveProperty("canSave", true);
  page.remove();
  runtime.setSession({ epoch: 1, access: { role: "guest" } });
  await visit();
  expect(editor).toHaveProperty("canSave", false);
});

test("the form is told about the design, and once it is saved the page says so", async () => {
  const { design } = await openDesign();
  save();
  const [given] = (await dialog()).children;
  expect(given).toMatchObject({ extension: "cad", noun: "design", name: "Untitled design", isOwnDesign: true });
  expect(given).toHaveProperty("summary", "0 bodies");
  fireEvent.click(screen.getByRole("button", { name: "Save to project" }));
  await gone();
  expect([design.name, design.saved, design.isSaved]).toEqual([
    "Sensor case",
    { ...revision, fileName: "Sensor case.cad" },
    true,
  ]);
  expect(document.title).toBe("Sensor case · CAD");
  await waitFor(() => expect(document.activeElement?.textContent).toBe("cad-editor"));
});

test("Cancel and Escape close it, and the next time it is the same form", async () => {
  const { design } = await openDesign();
  save();
  const [first] = (await dialog()).children;
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await gone();
  save();
  const again = await dialog();
  expect(again.firstElementChild).toBe(first ?? null);
  const pressed = new Event("cancel", { cancelable: true });
  again.dispatchEvent(pressed);
  expect(pressed.defaultPrevented).toBe(true);
  await gone();
  expect(design.saved).toBeUndefined();
});

test("it is still there after the page was away, and a save that ends meanwhile is not lost", async () => {
  const { design, page } = await openDesign();
  save();
  await dialog();
  page.remove();
  expect(screen.queryAllByRole("dialog").length).toBe(0);
  document.body.append(page);
  const button = await screen.findByRole("button", { name: "Save to project" });
  page.remove();
  fireEvent.click(button);
  await waitFor(() => expect(design.isSaved).toBe(true));
  await visit();
  expect(screen.queryAllByRole("dialog").length).toBe(0);
  expect(document.title).toBe("Sensor case · CAD");
});

test("a form that arrives after the page is gone is not shown", async () => {
  const late = Promise.withResolvers<HTMLElement>();
  form = () => late.promise;
  const { page } = await openDesign();
  save();
  page.remove();
  late.resolve(standIn());
  await late.promise;
  await visit();
  expect(screen.queryAllByRole("dialog").length).toBe(0);
});

test("a form that cannot be loaded says so", async () => {
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  form = () => Promise.reject(new Error("Offline"));
  await openDesign();
  save();
  await dialog();
  expect(screen.getByText("Library could not be loaded. Reload the page to try again.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await gone();
  log.mockRestore();
});

test("a design in Library is saved without a question, each time from its newest revision", async () => {
  const saved = { ...revision, fileName: "Sensor case.cad" };
  const design = new OpenDesign("Sensor case", EMPTY_DESIGN, { profile: "maker", saved });
  await design.opened;
  runtime.openWork.hold(design);
  await visit();
  const from: unknown[] = [];
  let placed = 0;
  revisions = async () => {
    placed += 1;
    const made = standIn();
    const save = async () => {
      from.push(Reflect.get(made, "from"));
      const file: unknown = await Reflect.get(made, "give")();
      const detail = { ...saved, revisionId: `r${from.length + 1}`, revision: from.length + 1, file };
      made.dispatchEvent(new CustomEvent("projects-file-saved", { bubbles: true, detail }));
    };
    return Object.assign(made, { save });
  };
  save();
  await dialog();
  await gone();
  expect(design.saved).toEqual({ ...saved, revisionId: "r2", revision: 2 });
  save();
  await waitFor(() => expect(design.saved?.revision).toBe(3));
  await gone();
  expect(from).toEqual([saved, { ...saved, revisionId: "r2", revision: 2 }]);
  expect(placed).toBe(1);
});

test("after its first save a design gets the form for revisions", async () => {
  const { design } = await openDesign();
  save();
  await dialog();
  fireEvent.click(screen.getByRole("button", { name: "Save to project" }));
  await gone();
  const made = standIn();
  revisions = async () => made;
  save();
  expect((await dialog()).firstElementChild).toBe(made);
  expect(made).toHaveProperty("from", design.saved);
});
