import { expect, test } from "bun:test";
import type { SavedRevision } from "@prism3d/shared/library";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import type { PartRef } from "../../../open/part-membership";
import { partKey } from "../../../open/part-placements";
import type { LoadedParts } from "../../../open/worker-side";
import { chooseDevice, dialog, dialogButton, drag, mountPartControls, original } from "./part-controls-fixture";
import { stubMenu } from "./row-menu-fixture";

const spacer = () => new File(["intake fixture"], "Spacer.stl", { type: "model/stl" });
const clip = () => new File(["warning fixture"], "Clip.step");
const imported: PartRef = { source: 1, plate: 1, index: 0 };
const loaded = {
  status: "ready",
  parts: [imported],
  warnings: [],
  notes: [],
} satisfies LoadedParts;
const withWarnings = {
  ...loaded,
  warnings: [{ kind: "step-shape", name: "Fixture clip", count: 1 }],
} satisfies LoadedParts;

const button = (name: string) => screen.getByRole("button", { name });
const partActions = () => button("Actions for Part 1");
const openActions = () => {
  const trigger = partActions();
  const menu = stubMenu(trigger);
  fireEvent.click(trigger);
  return (name: string) => within(menu).getByRole("menuitem", { name, hidden: true });
};
const destinations = () => {
  fireEvent.click(openActions()("Move to another plate…"));
  return within(dialog("Move to another plate"));
};
const plate = (number: number) => button(`Plate ${number} actions`);

test("the selected part's lock status is exposed on its row while the menu returns focus", async () => {
  const { draw, model } = await mountPartControls({ copying: true });
  const selection = button("Select Part 1");
  fireEvent.click(selection);
  fireEvent.click(openActions()("Lock"));
  draw();
  const mark = screen.getByRole("status", { name: "Part placement locks" });
  expect(mark.isConnected).toBe(true);
  expect(document.activeElement).toBe(partActions());
  expect(screen.getByRole("button", { name: "Select Part 1", description: "Locked", pressed: true })).toBe(selection);
  expect(model.parts.lockedParts("plate1")).toEqual([original]);
  fireEvent.click(openActions()("Unlock"));
  draw();
  expect(screen.queryByRole("status", { name: "Part placement locks" })).toBeNull();
  expect(selection.hasAttribute("aria-describedby")).toBe(false);
});

test("row actions stage and commit the current part without disturbing the plate order", async () => {
  const { model } = await mountPartControls({ copying: true });
  // Display indexing is distinct from the immutable build item key used in a preview.
  fireEvent.click(openActions()("Copy…"));
  expect(dialog("Copy parts").isConnected).toBe(true);
  expect(model.history.undo).toBe(false);
  const form = dialog("Copy parts").querySelector("form");
  if (!form) throw new Error("Missing copy form");
  fireEvent.submit(form);
  expect(model.parts.membership("plate1")?.added).toEqual([{ ...original, copy: 1 }]);
  expect(model.plates.map(({ id }) => id)).toEqual(["plate1", "plate2", "plate3", "plate4"]);
  expect(document.activeElement).toBe(plate(1));
});

test("the toolbar can duplicate the sole editable occurrence without selecting it first", async () => {
  const { model } = await mountPartControls({ copying: true });
  const duplicate = button("Duplicate…");
  expect(duplicate).toHaveProperty("disabled", false);
  duplicate.focus();
  duplicate.click();
  dialogButton("Copy parts", "Cancel").click();
  expect(document.activeElement).toBe(duplicate);
  expect(model.history.undo).toBe(false);
  duplicate.click();
  const form = dialog("Copy parts").querySelector("form");
  if (!form) throw new Error("Missing copy form");
  fireEvent.submit(form);
  expect(model.parts.membership("plate1")?.added).toEqual([{ ...original, copy: 1 }]);
});

test("the caution on an added part reopens the warnings from that source", async () => {
  const { model, worker, showAddedWarning } = await mountPartControls();
  chooseDevice(clip());
  const request = await worker.intake.promise;
  worker.finish(request, withWarnings);
  await screen.findByRole("dialog", { name: "Review imported parts" });
  dialogButton("Review imported parts", "Continue with warnings").click();
  showAddedWarning({ index: 0, name: "Clip", ref: imported, printable: true, warning: true });
  const caution = button("Review warnings for Clip");
  caution.focus();
  caution.click();
  const review = dialog("Unreadable items");
  expect(within(review).getByRole("listitem").getAttribute("data-notice")).toBe("step-shape");
  dialogButton("Unreadable items", "Back to plate").click();
  expect(document.activeElement).toBe(caution);
  expect(model.parts.membership("plate1")?.added).toEqual([imported]);
});

test("device intake opens the model-only file picker and adds a clean read to the selected plate", async () => {
  const { model, worker } = await mountPartControls({ selected: "plate2" });
  const opener = button("Add part");
  const file = spacer();
  const picker = chooseDevice(file);
  expect(picker.accept.split(",")).toEqual([".3mf", ".stl", ".step", ".stp", ".cad"]);
  expect(screen.getByRole("progressbar", { name: "Reading parts" }).isConnected).toBe(true);
  expect(document.activeElement === dialogButton("Reading parts", "Cancel")).toBe(true);
  expect(model.parts.membership("plate2")?.added).toEqual([]);

  const request = await worker.intake.promise;
  expect(request.name).toBe("Spacer.stl");
  expect(request.file).toBe(file);
  worker.finish(request, loaded);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(model.parts.membership("plate2")?.added).toEqual([imported]);
  expect(model.parts.membership("plate1")?.added).toEqual([]);
  expect(document.activeElement === opener).toBe(true);
});

test("an empty device selection leaves the add options open and Library is absent when not installed", async () => {
  await mountPartControls();
  chooseDevice();
  const options = within(dialog("Add part"));
  expect(options.queryByRole("button", { name: "From Library" })).toBeNull();
  expect(screen.queryByRole("progressbar")).toBeNull();
  fireEvent.click(options.getByRole("button", { name: "Cancel" }));
  expect(document.activeElement === button("Add part")).toBe(true);
});

test("canceling an in-flight read discards the staged source and ignores its late success", async () => {
  const { model, worker } = await mountPartControls();
  chooseDevice(spacer());
  const request = await worker.intake.promise;
  fireEvent.click(dialogButton("Reading parts", "Cancel"));
  expect(await worker.discarded.promise).toBe(request.source);
  fireEvent.click(button("Add part"));
  worker.finish(request, loaded);
  // Let the settled worker reply reach the UI before checking that it didn't replace the new dialog.
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(dialog("Add part").isConnected).toBe(true);
  expect(screen.queryByRole("dialog", { name: "Review imported parts" })).toBeNull();
  expect(model.history.undo).toBe(false);
});

test.each([
  ["commits the staged part", "Continue with warnings", [imported]],
  ["discards the staged part", "Cancel", []],
] as const)("warning review %s only after the user decides", async (_, decision, expected) => {
  const { model, worker } = await mountPartControls();
  chooseDevice(clip());
  const request = await worker.intake.promise;
  worker.finish(request, withWarnings);
  const review = await screen.findByRole("dialog", { name: "Review imported parts" });
  const warning = within(review).getByRole("listitem");
  expect(warning.getAttribute("data-notice")).toBe("step-shape");
  expect(within(warning).getByText("Fixture clip").isConnected).toBe(true);
  expect(model.history.undo).toBe(false);
  expect(document.activeElement === within(review).getByRole("button", { name: "Cancel" })).toBe(true);

  fireEvent.click(within(review).getByRole("button", { name: decision }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement === button("Add part")).toBe(true);
  if (decision === "Cancel") expect(await worker.discarded.promise).toBe(request.source);
  expect(model.parts.membership("plate1")?.added).toEqual(expected);
  expect(model.history.undo).toBe(decision === "Continue with warnings");
});

const capacity = "This file or the combined model exceeds what Slicer can hold.";
const unplaced = "Slicer couldn’t determine the part positions in this file.";
const refused: readonly (readonly [LoadedParts, string])[] = [
  [{ status: "too-large", at: "" }, capacity],
  [{ status: "capacity" }, capacity],
  [{ status: "unplaced" }, unplaced],
  [{ status: "failed" }, "Slicer couldn’t add parts from this file."],
];

function dismissMoveRefusal() {
  expect(within(dialog("Part not moved")).getByRole("alert").isConnected).toBe(true);
  fireEvent.click(dialogButton("Part not moved", "Back to plate"));
}

async function expectRefusal(message: string) {
  const refusal = await screen.findByRole("dialog", { name: "Parts not added" });
  // These cases distinguish the specific recovery copy surfaced by PartControls; the alert has no reason attribute.
  expect(within(refusal).getByRole("alert").textContent).toBe(message);
  const back = within(refusal).getByRole("button", { name: "Back to plate" });
  expect(document.activeElement === back).toBe(true);
  fireEvent.click(back);
  expect(screen.queryByRole("dialog")).toBeNull();
}

test.each(refused)(
  "a refused read %j explains why nothing was added and returns to the plate",
  async (result, message) => {
    const { model, worker } = await mountPartControls();
    chooseDevice(spacer());
    worker.finish(await worker.intake.promise, result);
    await expectRefusal(message);
    expect(model.history.undo).toBe(false);
    expect(document.activeElement === button("Add part")).toBe(true);
  },
);

const saved: SavedRevision = {
  projectId: "fixture",
  projectTitle: "Jig",
  fileId: "clip",
  revisionId: "earlier",
  revision: 1,
  fileName: "Clip.step",
};

async function openLibrary() {
  fireEvent.click(button("Add part"));
  fireEvent.click(dialogButton("Add part", "From Library"));
  return screen.findByRole("region", { name: "Projects revision chooser" });
}

function chooseRevision(chooser: HTMLElement, revision: SavedRevision) {
  fireEvent(chooser, new CustomEvent("projects-file-chosen", { bubbles: true, detail: revision }));
}

test("Library intake filters sliced revisions and stages the selected model before showing its warnings", async () => {
  const { model, worker } = await mountPartControls({ fetch: async () => new Response("library fixture") });
  const chooser = await openLibrary();
  expect(chooser).toHaveProperty("choice", {
    extensions: ["3mf", "stl", "step", "stp", "cad"],
    noun: "model to add",
    history: true,
  });
  chooseRevision(chooser, { ...saved, fileName: "Clip.gcode" });
  expect(dialog("Add from Library").isConnected).toBe(true);

  chooseRevision(chooser, saved);
  expect(screen.getByRole("progressbar", { name: "Reading parts" }).isConnected).toBe(true);
  const request = await worker.intake.promise;
  expect(request.name).toBe("Clip.step");
  expect(await request.file.text()).toBe("library fixture");
  const other = { source: 1, plate: 1, index: 1 };
  worker.finish(request, { ...withWarnings, parts: [imported, other] });
  const review = await screen.findByRole("dialog", { name: "Review imported parts" });
  expect(model.history.undo).toBe(false);
  fireEvent.click(within(review).getByRole("button", { name: "Continue with warnings" }));
  expect(model.parts.membership("plate1")?.added).toEqual([imported, other]);
  expect(document.activeElement === button("Add part")).toBe(true);
});

test("a Library revision the user can no longer read gives the access refusal without adding parts", async () => {
  const { model } = await mountPartControls({ fetch: async () => new Response(null, { status: 403 }) });
  chooseRevision(await openLibrary(), saved);
  await expectRefusal("You no longer have access to this Library revision.");
  expect(model.history.undo).toBe(false);
});

test("accepting warnings cannot commit a staged model to a destination that was removed during review", async () => {
  const { model, worker } = await mountPartControls({ selected: "plate2" });
  chooseDevice(clip());
  worker.finish(await worker.intake.promise, withWarnings);
  const accept = await screen.findByRole("button", { name: "Continue with warnings" });
  expect(model.command({ type: "remove-plate", plate: "plate2" })).toBe(true);
  fireEvent.click(accept);
  await expectRefusal(unplaced);
  expect(model.parts.membership("plate1")?.added).toEqual([]);
  expect(model.parts.membership("plate2")).toBeUndefined();
});

test("move lists only eligible destinations and transfers the exact original occurrence", async () => {
  const { model } = await mountPartControls();
  const choices = destinations();
  expect(choices.queryByRole("button", { name: "Plate 01 Body" })).toBeNull();
  expect(choices.queryByRole("button", { name: "Plate 04 Unverified" })).toBeNull();
  expect(choices.getAllByRole("button")).toHaveLength(3);
  expect(choices.getByRole("button", { name: "Plate 03" }).isConnected).toBe(true);
  expect(model.history.undo).toBe(false);
  fireEvent.click(choices.getByRole("button", { name: "Plate 02 Spare" }));
  expect(model.parts.membership("plate1")).toEqual({ excluded: [5], added: [] });
  expect(model.parts.membership("plate2")).toEqual({ excluded: [], added: [original] });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement === plate(1)).toBe(true);
});

test("the application's dialog cancel handler restores focus to the original row action without moving it", async () => {
  const { model } = await mountPartControls();
  destinations();
  const cancel = new Event("cancel", { cancelable: true });
  fireEvent(dialog("Move to another plate"), cancel);
  expect(cancel.defaultPrevented).toBe(true);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement === partActions()).toBe(true);
  expect(model.history.undo).toBe(false);
});

test("a move refused after the chosen plate disappears preserves the original occurrence", async () => {
  const { model } = await mountPartControls();
  const destination = destinations().getByRole("button", { name: "Plate 02 Spare" });
  expect(model.command({ type: "remove-plate", plate: "plate2" })).toBe(true);
  fireEvent.click(destination);
  dismissMoveRefusal();
  expect(model.parts.membership("plate1")).toEqual({ excluded: [], added: [] });
  expect(document.activeElement === partActions()).toBe(true);
});

test("a locked destination is selectable; cancel and stale confirmation do not consume redo", async () => {
  const { model } = await mountPartControls();
  const lock = { type: "set-plate-lock", plate: "plate2", locked: true } as const;
  expect(model.command(lock)).toBe(true);
  const choose = () => fireEvent.click(destinations().getByRole("button", { name: "Plate 02 Spare · Locked" }));
  const confirmation = "Move into locked plate";
  choose();
  expect(document.activeElement).toBe(dialogButton(confirmation, "Cancel"));
  fireEvent.click(dialogButton(confirmation, "Cancel"));
  expect(document.activeElement).toBe(partActions());
  choose();
  const move = dialogButton(confirmation, "Move");
  expect(model.command({ type: "undo" })).toBe(true);
  fireEvent.click(move);
  dismissMoveRefusal();
  expect(model.history).toEqual({ undo: false, redo: true, discard: false });
  expect(model.parts.membership("plate1")?.excluded).toEqual([]);
  expect(model.parts.membership("plate2")?.added).toEqual([]);
});

test("remove uses the occurrence ref rather than the row index and focuses the source plate's actions", async () => {
  const { model } = await mountPartControls();
  expect(screen.queryByRole("button", { name: "Actions for Read-only reference" })).toBeNull();
  fireEvent.click(openActions()("Remove part"));
  expect(model.parts.membership("plate1")).toEqual({ excluded: [5], added: [] });
  expect(model.plates.find(({ id }) => id === "plate1")?.items).toBe(2);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement === plate(1)).toBe(true);
});

test("add is unavailable on a plate that cannot accept parts", async () => {
  await mountPartControls({ selected: "plate4" });
  expect(screen.queryByRole("button", { name: "Add part" })).toBeNull();
});

test("move is disabled if no other plate accepts parts", async () => {
  const { model } = await mountPartControls();
  model.command({ type: "remove-plate", plate: "plate2" });
  model.command({ type: "remove-plate", plate: "plate3" });
  expect(openActions()("Move to another plate…")).toHaveProperty("disabled", true);
});

function sourceRow(action: string) {
  const rows = within(screen.getByRole("list", { name: "Parts on source plate" })).getAllByRole("listitem");
  const row = rows.find((candidate) => within(candidate).queryByRole("button", { name: action }));
  if (!row) throw new Error(`Missing source row: ${action}`);
  return row;
}

test("drag guards leave same-plate, inadmissible, and external drops unclaimed", async () => {
  const { model } = await mountPartControls();
  const row = sourceRow("Actions for Part 1");
  const transfer = new DataTransfer();
  expect(drag(plate(2), "drop", transfer).defaultPrevented).toBe(false);
  drag(screen.getByText("Read-only reference"), "dragstart", transfer);
  expect(drag(plate(2), "dragover", transfer).defaultPrevented).toBe(false);
  drag(row, "dragstart");
  expect(drag(plate(2), "dragover", transfer).defaultPrevented).toBe(false);
  drag(row, "dragstart", transfer);
  expect(transfer.effectAllowed).toBe("move");
  expect(drag(plate(1), "dragover", transfer).defaultPrevented).toBe(false);
  expect(drag(plate(1), "drop", transfer).defaultPrevented).toBe(false);
  expect(drag(plate(4), "dragover", transfer).defaultPrevented).toBe(false);
  expect(drag(plate(4), "drop", transfer).defaultPrevented).toBe(false);
  expect(drag(plate(2), "dragover").defaultPrevented).toBe(false);
  expect(model.history.undo).toBe(false);
});

test("ending a drag releases its ref, and an accepted drop consumes the next ref only once", async () => {
  const { model } = await mountPartControls();
  const destination = plate(2);
  const old = sourceRow("Actions for Part 1");
  const current = sourceRow("Actions for Spacer");
  const transfer = new DataTransfer();
  drag(old, "dragstart", transfer);
  drag(old, "dragend", transfer);
  expect(drag(destination, "drop", transfer).defaultPrevented).toBe(false);

  drag(current, "dragstart", transfer);
  expect(drag(destination, "dragover", transfer).defaultPrevented).toBe(true);
  expect(transfer.dropEffect).toBe("move");
  expect(drag(destination, "drop", transfer).defaultPrevented).toBe(true);
  expect(drag(plate(3), "drop", transfer).defaultPrevented).toBe(false);
  expect(model.parts.membership("plate1")?.excluded).toEqual([6]);
  expect(model.parts.membership("plate2")?.added).toEqual([{ source: 0, plate: 7, index: 6 }]);
  expect(model.parts.membership("plate3")?.added).toEqual([]);
});

test("a drop onto a locked plate requires the same explicit confirmation as the menu", async () => {
  const { model } = await mountPartControls();
  model.command({ type: "set-plate-lock", plate: "plate2", locked: true });
  const destination = plate(2);
  const transfer = new DataTransfer();
  drag(sourceRow("Actions for Part 1"), "dragstart", transfer);
  expect(drag(destination, "dragover", transfer).defaultPrevented).toBe(true);
  expect(drag(destination, "drop", transfer).defaultPrevented).toBe(true);
  expect(model.parts.membership("plate1")?.excluded).toEqual([]);
  fireEvent.click(dialogButton("Move into locked plate", "Move"));
  expect(model.parts.membership("plate1")?.excluded).toEqual([5]);
  expect(model.parts.membership("plate2")?.added).toEqual([original]);
  expect(model.command({ type: "undo" })).toBe(true);
  expect(model.plates[1]?.locked).toBe(true);
  expect(model.parts.membership("plate2")?.added).toEqual([]);
});

test("part row keys distinguish source, original plate and occurrence even when another coordinate matches", () => {
  const refs = [original, { ...original, source: 1 }, { ...original, plate: 8 }, { ...original, index: 6 }];
  expect(new Set(refs.map(partKey)).size).toBe(4);
  expect(partKey({ ...original })).toBe(partKey(original));
});
