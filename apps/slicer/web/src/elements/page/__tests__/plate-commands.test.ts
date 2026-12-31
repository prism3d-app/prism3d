import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { ModelReader } from "../../../open/model-reader";
import { offer, open, resetServerSlice } from "./server-slice-fixture";

afterEach(resetServerSlice);

const button = (name: string) => screen.getByRole("button", { name });
function menuFor(option: HTMLElement) {
  const menu = option.nextElementSibling;
  if (!(menu instanceof HTMLElement)) throw new Error("Missing plate menu");
  return menu;
}

// Native top-layer behavior is covered in Chromium. Happy DOM only needs the events the controller consumes.
function options(number: string) {
  const option = button(`Plate ${number} actions`);
  const menu = menuFor(option);
  const set = (newState: string) => menu.dispatchEvent(Object.assign(new Event("beforetoggle"), { newState }));
  Object.defineProperties(menu, {
    showPopover: { value: () => set("open") },
    hidePopover: { value: () => set("closed") },
  });
  return option;
}

function command(option: HTMLElement, name: string) {
  return within(menuFor(option)).getByRole("menuitem", { name, hidden: true });
}

test("add, rename and reorder use model history, not the clicked row's position", async () => {
  const { page, runtime } = await open();
  const reader = new ModelReader(runtime.openWork);
  const model = reader.current;
  if (!model) throw new Error("Missing open document");
  expect(button("Undo").getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(button("Add plate"));
  await page.updateComplete;
  const menu = options("03");
  expect(document.activeElement === menu).toBe(true);
  expect(button("Plate 03").getAttribute("aria-pressed")).toBe("true");
  const added = model.plates[2]?.id;
  expect(added).toBeDefined();

  fireEvent.click(menu);
  expect(document.activeElement === command(menu, "Rename")).toBe(true);
  fireEvent.keyDown(command(menu, "Rename"), { key: "End" });
  expect(document.activeElement === command(menu, "Delete empty plate")).toBe(true);
  fireEvent.keyDown(command(menu, "Delete empty plate"), { key: "ArrowUp" });
  expect(document.activeElement === command(menu, "Lock")).toBe(true);
  fireEvent.keyDown(command(menu, "Lock"), { key: "ArrowUp" });
  expect(document.activeElement === command(menu, "Move up")).toBe(true);
  fireEvent.click(menu);
  expect(menu.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(menu);
  fireEvent.click(command(menu, "Rename"));
  const dialog = screen.getByRole("dialog", { name: "Rename plate" });
  const input = within(dialog).getByRole("textbox", { name: "Plate name" });
  const form = input.closest("form");
  if (!form) throw new Error("Missing rename form");
  fireEvent.change(input, { target: { value: "   " } });
  fireEvent.submit(form);
  expect(dialog.isConnected).toBe(true);
  fireEvent.change(input, { target: { value: " Spare " } });
  fireEvent.submit(form);
  await page.updateComplete;
  expect(button("Plate 03 Spare").getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(menu);
  fireEvent.click(command(menu, "Move up"));
  await page.updateComplete;
  expect(button("Plate 02 Spare").getAttribute("aria-pressed")).toBe("true");
  expect(model.plates[1]?.id).toBe(added);
  fireEvent.keyDown(button("Plate 02 Spare"), { key: "z", ctrlKey: true });
  await page.updateComplete;
  expect(model.plates[2]?.id).toBe(added);
  fireEvent.keyDown(button("Plate 03 Spare"), { key: "Z", metaKey: true, shiftKey: true });
  await page.updateComplete;
  expect(model.plates[1]?.id).toBe(added);
});

test("discard is disabled on a clean document and confirmation alone clears its edits and history", async () => {
  const { page, runtime } = await open();
  const model = new ModelReader(runtime.openWork).current;
  if (!model) throw new Error("Missing open document");
  const original = model.plates;
  const discard = button("Discard changes");
  expect(discard.getAttribute("aria-disabled")).toBe("true");
  expect(button("Undo").querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  expect(button("Redo").querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  fireEvent.click(discard);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(button("Add plate"));
  await page.updateComplete;
  expect(discard.getAttribute("aria-disabled")).toBe("false");
  fireEvent.click(discard);
  const prompt = () => within(screen.getByRole("dialog", { name: "Discard changes?" }));
  fireEvent.click(prompt().getByRole("button", { name: "Cancel" }));
  expect(model.plates).toHaveLength(original.length + 1);
  expect(document.activeElement).toBe(discard);
  expect(model.history.undo).toBe(true);
  fireEvent.click(discard);
  fireEvent.click(prompt().getByRole("button", { name: "Discard changes" }));
  await page.updateComplete;
  expect(model.plates).toEqual(original);
  expect(model.history).toEqual({ undo: false, redo: false, discard: false });
});

test("Lock and Unlock update the selected plate label and replay through keyboard history", async () => {
  const { page } = await open();
  const menu = options("01");
  const row = button("Plate 01 Housing");
  fireEvent.click(menu);
  fireEvent.click(command(menu, "Lock"));
  await page.updateComplete;
  expect(row.getAttribute("aria-describedby")).toBe("plate1-lock");
  expect(within(row).getByText("Locked").id).toBe("plate1-lock");
  expect(document.activeElement).toBe(menu);
  fireEvent.click(menu);
  fireEvent.click(command(menu, "Unlock"));
  await page.updateComplete;
  expect(row.hasAttribute("aria-describedby")).toBe(false);
  fireEvent.keyDown(menu, { key: "z", ctrlKey: true });
  await page.updateComplete;
  expect(row.getAttribute("aria-describedby")).toBe("plate1-lock");
  fireEvent.keyDown(menu, { key: "z", ctrlKey: true, shiftKey: true });
  await page.updateComplete;
  expect(row.hasAttribute("aria-describedby")).toBe(false);
});

test("removing an inactive plate never changes the selection, including when undo restores it", async () => {
  const { page, runtime } = await open([offer], undefined, false, [
    { number: 1, name: "Housing", items: 1, outside: 0 },
    { number: 2, name: "Lid", items: 1, outside: 0 },
  ]);
  const model = new ModelReader(runtime.openWork).current;
  if (!model) throw new Error("Missing open document");
  const remove = options("02");
  fireEvent.click(remove);
  fireEvent.keyDown(command(remove, "Rename"), { key: "Escape" });
  expect(remove.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(remove);
  fireEvent.keyDown(command(remove, "Rename"), { key: "Tab" });
  expect(remove.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(remove);
  fireEvent.click(command(remove, "Delete"));
  const dialog = screen.getByRole("dialog", { name: "Delete Lid?" });
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(model.plates).toHaveLength(2);
  expect(document.activeElement === remove).toBe(true);
  fireEvent.click(remove);
  fireEvent.click(command(remove, "Delete"));
  fireEvent.click(button("Delete plate"));
  await page.updateComplete;
  expect(model.plates).toHaveLength(1);
  expect(button("Plate 01 Housing").getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(button("Undo"));
  await waitFor(() => expect(button("Plate 02 Lid").isConnected).toBe(true));
  expect(button("Plate 01 Housing").getAttribute("aria-pressed")).toBe("true");

  fireEvent.click(button("Add plate"));
  await page.updateComplete;
  const empty = options("03");
  fireEvent.click(empty);
  fireEvent.click(command(empty, "Delete empty plate"));
  await page.updateComplete;
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(model.plates).toHaveLength(2);
});
