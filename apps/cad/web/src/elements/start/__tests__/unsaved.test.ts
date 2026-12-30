import { beforeEach, expect, spyOn, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { freshStorage } from "../../../drafts/__tests__/fresh";
import { ago, edited } from "../../../drafts/ago";
import { type Draft, discardDraft, keepDraft } from "../../../drafts/drafts";
import { element } from "../start";

if (!customElements.get("cad-start")) customElements.define("cad-start", element);

beforeEach(freshStorage);

const guide: Draft = { id: "a", profile: "maker", name: "Cable guide", editedAt: 1, writer: "w", stamp: "s" };
const clamp: Draft = { ...guide, id: "b", name: "Desk clamp", editedAt: 2 };
const keep = (draft: Draft) => keepDraft(draft, new Blob(["design"]), "x");

function signedIn(profile: string, remembered = true) {
  const runtime = new BrowserRuntime({ installed: [{ id: "cad", apiBase: "/api/cad/" }] });
  runtime.setSession({
    epoch: 1,
    access: { role: "admin", profile, version: 1 },
    ...(remembered ? { remembered: true } : {}),
  });
  return runtime;
}

async function open(profile = "maker", remembered = true) {
  const start = Object.assign(new element(), { runtime: signedIn(profile, remembered) });
  document.body.append(start);
  await start.updateComplete;
  return { start, view: within(start) };
}

test("a shared visit does not open the personal draft store, even for its owner", async () => {
  await keep(guide);
  const read = spyOn(indexedDB, "open");
  try {
    const { view } = await open("maker", false);
    expect(view.queryByRole("list", { name: "Not saved yet" })).toBeNull();
    expect(read).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
  }
});

test("the list shows each unsaved design, and asks the page to open or discard it", async () => {
  await keep(guide);
  await keep(clamp);
  const { start, view } = await open();
  await view.findByRole("list", { name: "Not saved yet" });
  const asked: unknown[] = [];
  start.addEventListener("cad-draft", ({ detail }) => asked.push(["open", detail.id]));
  start.addEventListener("cad-discard", ({ detail }) => asked.push(["discard", detail.id]));
  const [first] = view.getAllByRole("button", { name: /^Open/ });
  expect(first?.getAttribute("aria-label")).toBe("Open Desk clamp");
  if (first) fireEvent.click(first);
  fireEvent.click(view.getByRole("button", { name: "Discard Cable guide" }));
  expect(asked).toEqual([
    ["open", "b"],
    ["discard", "a"],
  ]);
});

test("changes to a design in Library say which revision they are of", async () => {
  const saved = { projectId: "p1", projectTitle: "Weather station", fileId: "f1", revisionId: "r3", revision: 3 };
  await keep({ ...guide, editedAt: Date.now(), saved: { ...saved, fileName: "Cable guide.cad" } });
  const { view } = await open();
  await view.findByText("Weather station / Revision 3 · Edited just now");
});

test("the list follows other tabs, and the focus does not get lost with a discarded design", async () => {
  await keep(guide);
  const { view } = await open();
  (await view.findByRole("button", { name: "Discard Cable guide" })).focus();
  await discardDraft("a");
  await waitFor(() => expect(view.queryAllByRole("list").length).toBe(0));
  await waitFor(() => expect(document.activeElement?.textContent).toBe("Start a design"));
  await keep(clamp);
  await view.findByText("Desk clamp");
});

test("another profile sees none of them, and neither does a page that was given its runtime later", async () => {
  await keep(guide);
  const { start, view } = await open("someone-else");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(view.queryByRole("list")).toBeNull();
  start.runtime = signedIn("maker");
  await view.findByText("Cable guide");
});

test("another person's designs leave the list at once, also when their own cannot be read", async () => {
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  await keep(guide);
  const { start, view } = await open();
  await view.findByText("Cable guide");
  Object.assign(globalThis, { indexedDB: undefined });
  start.runtime = signedIn("someone-else");
  await start.updateComplete;
  expect(view.queryByText("Cable guide")).toBeNull();
  await waitFor(() => expect(log).toHaveBeenCalled());
  log.mockRestore();
});

test("a browser without storage still starts a design", async () => {
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  Object.assign(globalThis, { indexedDB: undefined });
  const { view } = await open();
  await waitFor(() => expect(log).toHaveBeenCalled());
  expect(view.getByRole("button", { name: "Blank design" })).toBeTruthy();
  log.mockRestore();
});

test("Back leaves an unsaved design that could not be opened", async () => {
  const { start, view } = await open();
  start.status = { name: "Cable guide", isDraft: true, reason: "discarded" };
  await start.updateComplete;
  expect(view.queryByRole("button", { name: "Choose another file" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Back" }));
  await view.findByRole("button", { name: "Blank design" });
});

test("the time is there for what was edited today", () => {
  const time = new Date(2026, 5, 15, 8, 48);
  const said = time.toLocaleTimeString([], { timeStyle: "short" });
  expect(edited(time.getTime(), now)).toBe(`Edited at ${said}`);
  expect(edited(time.getTime() - 86_400_000, now)).toBe("Edited yesterday");
});

const now = new Date(2026, 5, 15, 9, 0).getTime();
test.each([
  [new Date(2026, 5, 15, 9, 1), "just now"],
  [new Date(2026, 5, 15, 8, 48), "12 minutes ago"],
  [new Date(2026, 5, 15, 6, 30), "2 hours ago"],
  [new Date(2026, 5, 14, 23, 0), "yesterday"],
  [new Date(2026, 5, 12, 23, 0), "3 days ago"],
  [new Date(2026, 1, 3), "on February 3, 2026"],
])("%s is %s", (then, said) => {
  expect(ago(then.getTime(), now)).toBe(said);
});
