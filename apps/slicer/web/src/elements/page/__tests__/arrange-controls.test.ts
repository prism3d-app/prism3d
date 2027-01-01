import { expect, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { partKey } from "../../../open/part-placements";
import { referenceVolume } from "../../../physical-target/reference-volume";
import { targetVolume } from "../../../physical-target/selection";
import { dialog, mountPartControls, original } from "./part-controls-fixture";

const arrange = () => screen.getByRole("button", { name: "Arrange" });
const notice = () => document.querySelector(".slicer-page-arrange-notice");

test("dispatches one reference-bed arrangement and reports a successful move without a confirmation", async () => {
  const { model, worker, draw } = await mountPartControls({ copying: true });
  arrange().click();
  arrange().click();
  expect(screen.getByText("Arranging parts…")).toBeDefined();
  const { id, keys, volume } = await worker.arranging.promise;
  expect(keys).toEqual([partKey(original)]);
  expect(volume).toEqual(referenceVolume.volume);
  worker.finishArrange(id, { arranged: 1, unplaced: [], edits: [{ part: original, deltaMm: [4, 5] }] });
  await screen.findByRole("heading", { name: "1 part arranged on Plate 01" });
  expect(screen.getByText(/^Reference only/)).toBeDefined();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(model.parts.membership("plate1")?.placements?.[0]?.transform[3]).toEqual([4, 5, 0]);
  expect(model.command({ type: "undo" })).toBe(true);
  draw();
  expect(notice()).toBeNull();
  expect(model.history.undo).toBe(false);
});

test("a selected printer uses its catalog volume, not the reference for that same printer", async () => {
  const { model, worker } = await mountPartControls({ copying: true });
  expect(model.setPhysicalTarget({ modelId: "snapmaker-u1", nozzleId: null, surfaceId: null })).toBe(true);
  expect(model.parts.membership("plate1")?.placements).toBeUndefined();
  arrange().click();
  const { volume, id } = await worker.arranging.promise;
  const selected = targetVolume("snapmaker-u1");
  if (!selected) throw new Error("The selected U1 must have catalog geometry");
  expect(volume).toBe(selected.volume);
  worker.finishArrange(id, { arranged: 1, unplaced: [], edits: [{ part: original, deltaMm: [4, 5] }] });
  await waitFor(() => expect(arrange().getAttribute("aria-busy")).toBe("false"));
  expect(model.parts.membership("plate1")?.placements?.[0]?.transform[3]).toEqual([4, 5, 0]);
  expect(screen.getByRole("status").querySelector("[data-arrange-volume='target']")).not.toBeNull();
});

test("a selected printer without geometry cannot arrange on the reference", async () => {
  const { model } = await mountPartControls({ copying: true });
  expect(model.setPhysicalTarget({ modelId: "bambu-p1s", nozzleId: null, surfaceId: null })).toBe(true);
  arrange().click();
  const status = screen.getByRole("status");
  expect(status.querySelector("[data-arrange-error='missing-build-volume']")?.textContent?.trim() ?? "").not.toBe("");
  expect(status.querySelector("[data-arrange-volume]")).toBeNull();
  expect(arrange().getAttribute("aria-busy")).toBe("false");
  expect(model.parts.membership("plate1")?.placements).toBeUndefined();
});

test("changing hardware invalidates a pending arrangement even if Undo restores the target", async () => {
  const { worker, model } = await mountPartControls({ copying: true });
  arrange().click();
  const { id } = await worker.arranging.promise;
  expect(model.setPhysicalTarget({ modelId: "bambu-a1-mini", nozzleId: null, surfaceId: null })).toBe(true);
  expect(model.command({ type: "undo" })).toBe(true);
  worker.finishArrange(id, { arranged: 1, unplaced: [], edits: [{ part: original, deltaMm: [3, 4] }] });
  await waitFor(() => expect(arrange().getAttribute("aria-busy")).toBe("false"));
  expect(model.parts.membership("plate1")?.placements).toBeUndefined();
  expect(model.history.undo).toBe(false);
});

test("a finished request for the previous printer clears its busy notice without making an edit", async () => {
  const { worker, model } = await mountPartControls({ copying: true });
  arrange().click();
  const { id } = await worker.arranging.promise;
  const selected = { modelId: "bambu-a1-mini", nozzleId: null, surfaceId: null };
  expect(model.setPhysicalTarget(selected)).toBe(true);
  worker.finishArrange(id, { arranged: 1, unplaced: [], edits: [{ part: original, deltaMm: [3, 4] }] });
  await waitFor(() => expect(arrange().getAttribute("aria-busy")).toBe("false"));
  expect(notice()).toBeNull();
  expect(model.physicalTarget).toEqual(selected);
  expect(model.parts.membership("plate1")?.placements).toBeUndefined();
});

test("unplaced reports the occurrence by name and does not create another plate", async () => {
  const { model, worker } = await mountPartControls({ copying: true });
  arrange().click();
  const { id } = await worker.arranging.promise;
  worker.finishArrange(id, { arranged: 0, unplaced: [{ part: original, name: "Bracket" }], edits: [] });
  await screen.findByRole("heading", { name: "1 part unplaced on Plate 01" });
  expect(screen.getByText(/Bracket stayed where it was/)).toBeDefined();
  expect(screen.getByText(/Nothing was moved/)).toBeDefined();
  expect(model.plates).toHaveLength(4);
  expect(model.history.undo).toBe(false);
});

test.each(["plate", "part"] as const)("a locked %s cannot be arranged", async (scope) => {
  const { model } = await mountPartControls({ copying: true });
  if (scope === "plate") model.command({ type: "set-plate-lock", plate: "plate1", locked: true });
  else model.parts.setPartLock("plate1", [original], true);
  arrange().click();
  expect(screen.getByText(scope === "plate" ? /This plate is locked/ : /No unlocked parts to arrange/)).toBeDefined();
  expect(model.parts.membership("plate1")?.placements).toBeUndefined();
});

test("closing an unrelated dialog does not invalidate a pending Arrange result", async () => {
  const { worker, model } = await mountPartControls({ copying: true });
  arrange().click();
  const { id } = await worker.arranging.promise;
  screen.getByRole("button", { name: "Add part" }).click();
  fireEvent(dialog("Add part"), new Event("cancel", { cancelable: true }));
  worker.finishArrange(id, { arranged: 1, unplaced: [], edits: [{ part: original, deltaMm: [3, 4] }] });
  await screen.findByRole("heading", { name: "1 part arranged on Plate 01" });
  expect(model.history.undo).toBe(true);
});

test("unavailable geometry or a failed plan makes no edit", async () => {
  const { controls, model, worker } = await mountPartControls({ copying: true });
  arrange().click();
  const { id } = await worker.arranging.promise;
  worker.finishArrange(id, undefined);
  await screen.findByText(/No parts were moved/);
  const chip = arrange();
  controls.placement?.sync("plate1", undefined);
  chip.click();
  expect(screen.getByText(/This plate isn’t ready/)).toBeDefined();
  expect(model.history.undo).toBe(false);
});
