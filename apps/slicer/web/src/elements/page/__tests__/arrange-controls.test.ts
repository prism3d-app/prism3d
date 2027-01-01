import { expect, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { partKey } from "../../../open/part-placements";
import { referenceVolume } from "../../../physical-target/reference-volume";
import { dialog, mountPartControls, original } from "./part-controls-fixture";

const arrange = () => screen.getByRole("button", { name: "Arrange" });
const notice = () => document.querySelector(".slicer-page-arrange-notice");

test("dispatches one reference-bed arrangement and reports a successful move without a confirmation", async () => {
  const { model, worker, draw } = await mountPartControls({ copying: true });
  arrange().click();
  arrange().click();
  expect(notice()?.textContent).toContain("Arranging parts");
  const { id, keys, volume } = await worker.arranging.promise;
  expect(keys).toEqual([partKey(original)]);
  expect(volume).toEqual(referenceVolume.volume);
  worker.finishArrange(id, { arranged: 1, unplaced: [], edits: [{ part: original, deltaMm: [4, 5] }] });
  await waitFor(() => expect(notice()?.textContent).toContain("1 part arranged on Plate 01"));
  expect(notice()?.textContent).toContain("Reference only");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(model.parts.membership("plate1")?.placements?.[0]?.transform[3]).toEqual([4, 5, 0]);
  expect(model.command({ type: "undo" })).toBe(true);
  draw();
  expect(notice()).toBeNull();
  expect(model.history.undo).toBe(false);
});

test("unplaced reports the occurrence by name and does not create another plate", async () => {
  const { model, worker } = await mountPartControls({ copying: true });
  arrange().click();
  const { id } = await worker.arranging.promise;
  worker.finishArrange(id, { arranged: 0, unplaced: [{ part: original, name: "Bracket" }], edits: [] });
  await waitFor(() => expect(notice()?.textContent).toContain("1 part unplaced on Plate 01"));
  expect(notice()?.textContent).toContain("Bracket stayed where it was");
  expect(notice()?.textContent).toContain("Nothing was moved");
  expect(model.plates).toHaveLength(4);
  expect(model.history.undo).toBe(false);
});

test.each(["plate", "part"] as const)("a locked %s cannot be arranged", async (scope) => {
  const { model } = await mountPartControls({ copying: true });
  if (scope === "plate") model.command({ type: "set-plate-lock", plate: "plate1", locked: true });
  else model.parts.setPartLock("plate1", [original], true);
  arrange().click();
  expect(notice()?.textContent).toContain(scope === "plate" ? "This plate is locked" : "No unlocked parts to arrange");
  expect(model.parts.membership("plate1")?.placements).toBeUndefined();
});

test("closing an unrelated dialog does not invalidate a pending Arrange result", async () => {
  const { worker, model } = await mountPartControls({ copying: true });
  arrange().click();
  const { id } = await worker.arranging.promise;
  screen.getByRole("button", { name: "Add part" }).click();
  fireEvent(dialog("Add part"), new Event("cancel", { cancelable: true }));
  worker.finishArrange(id, { arranged: 1, unplaced: [], edits: [{ part: original, deltaMm: [3, 4] }] });
  await waitFor(() => expect(notice()?.textContent).toContain("1 part arranged"));
  expect(model.history.undo).toBe(true);
});

test("unavailable geometry or a failed plan makes no edit", async () => {
  const { controls, model, worker } = await mountPartControls({ copying: true });
  arrange().click();
  const { id } = await worker.arranging.promise;
  worker.finishArrange(id, undefined);
  await waitFor(() => expect(notice()?.textContent).toContain("No parts were moved"));
  const chip = arrange();
  controls.placement?.sync("plate1", undefined);
  chip.click();
  expect(notice()?.textContent).toContain("This plate isn’t ready");
  expect(model.history.undo).toBe(false);
});
