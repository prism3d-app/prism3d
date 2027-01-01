import { expect, test } from "bun:test";
import { fireEvent, screen, within } from "@testing-library/dom";
import type { ArrangeProposal } from "../../../open/arrange-projection";
import { targetVolume } from "../../../physical-target/selection";
import { mountPartControls, original } from "./part-controls-fixture";

const unplaced: ArrangeProposal = { arranged: 0, unplaced: [{ part: original, name: "Bracket" }], edits: [] };
const packed: ArrangeProposal = { arranged: 1, unplaced: [], edits: [{ part: original, deltaMm: [4, 5] }] };
const button = (name: string) => screen.getByRole("button", { name });

const a1Mini = { modelId: "bambu-a1-mini", nozzleId: null, surfaceId: null };

async function overflow(setup = false) {
  const fixture = await mountPartControls({ copying: true });
  if (setup) expect(fixture.model.setPhysicalTarget(a1Mini)).toBe(true);
  button("Arrange").click();
  const { id } = await fixture.worker.arranging.promise;
  fixture.worker.finishArrange(id, unplaced);
  await screen.findByRole("heading", { name: "1 part unplaced on Plate 01" });
  return fixture;
}

test("only verified destinations appear; moving to an existing plate is a separate document edit", async () => {
  const { worker, model } = await overflow();
  model.command({ type: "set-plate-lock", plate: "plate2", locked: true });
  const requested: (number | null)[] = [];
  worker.answerArrange = (message) => {
    expect(message.incoming).toBe(true);
    requested.push(message.plate);
    return packed;
  };
  button("Choose another plate…").click();
  const existing = await screen.findByRole("button", { name: "Move to Plate 03" });
  expect(requested).toEqual([null, 20]);
  expect(screen.queryByRole("button", { name: "Move to Plate 02" })).toBeNull();
  expect(model.parts.membership("plate1")?.excluded).toEqual([]);
  existing.click();
  expect(model.parts.membership("plate1")?.excluded).toEqual([original.index]);
  expect(model.parts.membership("plate3")?.added).toEqual([original]);
  expect(model.command({ type: "undo" })).toBe(true);
  expect(model.parts.membership("plate1")?.excluded).toEqual([]);
  expect(model.plates).toHaveLength(4);
});

test("both overflow destinations use the selected volume checked by Arrange", async () => {
  const { worker, model } = await overflow(true);
  const selected = targetVolume(a1Mini.modelId);
  if (!selected) throw new Error("The selected A1 mini must have catalog geometry");
  worker.answerArrange = ({ volume }) => {
    expect(volume).toBe(selected.volume);
    return packed;
  };
  button("Choose another plate…").click();
  const existing = await screen.findByRole("button", { name: "Move to Plate 02" });
  expect(existing.hasAttribute("disabled")).toBe(false);
  const dialog = screen.getByRole("dialog");
  expect(dialog.querySelector("[data-arrange-volume='target']")).not.toBeNull();
  within(dialog).getByRole("button", { name: "Add plate and move" }).click();
  expect(model.parts.membership("plate5")?.placements?.[0]?.transform[3]).toEqual([4, 5, 0]);
});

test("a changed physical target prevents the overflow preview from offering destinations", async () => {
  const { worker, model, draw } = await overflow(true);
  worker.answerArrange = () => {
    expect(model.setPhysicalTarget(null)).toBe(true);
    return packed;
  };
  button("Choose another plate…").click();
  const back = await screen.findByRole("button", { name: "Back" });
  expect(screen.queryByRole("button", { name: "Add plate and move" }) === null).toBe(true);
  back.click();
  draw();
  expect(screen.queryByRole("button", { name: "Choose another plate…" })).toBeNull();
  expect(model.parts.membership("plate1")?.excluded).toEqual([]);
  expect(model.plates).toHaveLength(4);
});

test("a checked destination cannot be confirmed after undoing a target switch", async () => {
  const { worker, model } = await overflow(true);
  worker.answerArrange = () => packed;
  button("Choose another plate…").click();
  const add = await screen.findByRole("button", { name: "Add plate and move" });
  expect(model.setPhysicalTarget(null)).toBe(true);
  expect(model.command({ type: "undo" })).toBe(true);
  add.click();
  (await screen.findByRole("button", { name: "Back" })).click();
  expect(model.parts.membership("plate1")?.excluded).toEqual([]);
  expect(model.plates).toHaveLength(4);
  button("Choose another plate…").click();
  (await screen.findByRole("button", { name: "Add plate and move" })).click();
  expect(model.parts.membership("plate5")?.added).toEqual([original]);
});

test("canceling overflow creates no plate, and the same arrangement can be used to add one later", async () => {
  const { worker, model } = await overflow();
  worker.answerArrange = (message) => (message.plate === null ? packed : unplaced);
  button("Choose another plate…").click();
  await screen.findByRole("button", { name: "Add plate and move" });
  const dialog = screen.getByRole("dialog", { name: "Move unplaced parts?" });
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(screen.getByRole("heading", { name: "1 part unplaced on Plate 01" })).toBeDefined();
  expect(model.plates).toHaveLength(4);
  expect(model.history.undo).toBe(false);
  button("Choose another plate…").click();
  (await screen.findByRole("button", { name: "Add plate and move" })).click();
  expect(model.parts.membership("plate5")?.added).toEqual([original]);
  expect(model.command({ type: "undo" })).toBe(true);
  expect(model.plates).toHaveLength(4);
});

test("no fit on an empty reference plate removes the add option without editing", async () => {
  const { worker, model } = await overflow();
  worker.answerArrange = () => unplaced;
  button("Choose another plate…").click();
  const dialog = await screen.findByRole("dialog", { name: "Couldn’t fit the parts on an empty plate" });
  expect(within(dialog).queryByRole("button", { name: "Add plate and move" })).toBeNull();
  within(dialog).getByRole("button", { name: "Back" }).click();
  expect(model.history.undo).toBe(false);
  expect(model.plates).toHaveLength(4);
});

test("destination confirmation cannot apply after another document edit", async () => {
  const { worker, model } = await overflow();
  worker.answerArrange = () => packed;
  button("Choose another plate…").click();
  const add = await screen.findByRole("button", { name: "Add plate and move" });
  expect(model.command({ type: "rename-plate", plate: "plate1", name: "Changed" })).toBe(true);
  add.click();
  await screen.findByRole("dialog", { name: "Move unavailable" });
  expect(model.parts.membership("plate1")?.excluded).toEqual([]);
  expect(model.plates).toHaveLength(4);
});
