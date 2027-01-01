import { expect, test } from "bun:test";
import { fireEvent, screen, within } from "@testing-library/dom";
import { render } from "lit";
import { IDENTITY } from "../../../../../../../shared/web/src/viewport/geometry";
import type { FillProposal } from "../../../open/arrange-projection";
import type { CopySource } from "../../../open/model-copy";
import type { FillDraft } from "../../../open/model-fill";
import { partKey } from "../../../open/part-placements";
import { referenceVolume } from "../../../physical-target/reference-volume";
import { FillControls } from "../fill-controls";
import { fillPanel } from "../fill-panel";
import { mountPartControls, original } from "./part-controls-fixture";

const button = (name: string) => screen.getByRole("button", { name });
const proposal: FillProposal = { copies: [{ part: original, deltaMm: [15, 0] }], limited: true };

async function editing(selected = true) {
  const fixture = await mountPartControls({ copying: true });
  const plate = fixture.model.plates[0];
  if (!plate) throw new Error("Missing plate");
  if (selected) button("Select Part 1").click();
  const opener = button("Add part");
  const fill = fixture.controls.fill;
  return { ...fixture, plate, opener, fill, open: () => fill.open(plate, opener) };
}

test("an incomplete search can safely add only the proposed placements, then return focus", async () => {
  const { model, worker, fill, opener, open } = await editing();
  open();
  await screen.findByText("Checking available space…");
  const { id, keys, volume } = await worker.filling.promise;
  expect(keys).toEqual([partKey(original)]);
  expect(volume).toEqual(referenceVolume.volume);
  worker.finishFill(id, proposal);
  const preview = await screen.findByRole("region", { name: "Search ended early" });
  expect(within(preview).getByText(/Only the copies shown will be added/)).toBeDefined();
  expect(fill.draft?.count).toBe(1);
  expect(model.history.undo).toBe(false);
  within(preview).getByRole("button", { name: "Add 1 copy" }).click();
  expect(fill.draft).toBeUndefined();
  expect(document.activeElement).toBe(opener);
  expect(model.parts.membership("plate1")?.added).toHaveLength(1);
  expect(model.command({ type: "undo" })).toBe(true);
  expect(model.parts.membership("plate1")?.added).toEqual([]);
});

test.each([
  { result: { copies: [], limited: false }, name: "No room for another copy" },
  { result: { copies: [], limited: true }, name: "Search ended before finding room" },
  { result: undefined, name: "Can’t check the part geometry" },
])("$name cannot add copies", async ({ result, name }) => {
  const { worker, open, model } = await editing();
  open();
  const { id } = await worker.filling.promise;
  worker.finishFill(id, result);
  const state = await screen.findByRole("region", { name });
  expect(within(state).queryByRole("button", { name: /^Add/ })).toBeNull();
  within(state).getByRole("button", { name: "Back" }).click();
  expect(model.history.undo).toBe(false);
});

test("no selection is unavailable even when the plate has one selectable part", async () => {
  const { open } = await editing(false);
  open();
  await screen.findByRole("region", { name: "Select parts to fill the bed" });
});

test("a lock does not allow the selected original to be copied by Fill", async () => {
  const { open, model } = await editing();
  expect(model.parts.setPartLock("plate1", [original], true)).toBe(true);
  open();
  const panel = await screen.findByRole("region", { name: "Cannot fill the bed" });
  expect(within(panel).getByText(/selected parts are locked/)).toBeDefined();
});

test("Escape cancels a pending search and late replies cannot replace it", async () => {
  const { worker, fill, open, opener, model } = await editing();
  open();
  const { id } = await worker.filling.promise;
  const cancelKey = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
  expect(fill.escape(cancelKey)).toBe(true);
  expect(cancelKey.defaultPrevented).toBe(true);
  worker.finishFill(id, proposal);
  await Promise.resolve();
  expect(fill.draft).toBeUndefined();
  expect(document.activeElement).toBe(opener);
  expect(model.history.undo).toBe(false);
});

test("a selection change makes the reviewed copies stale", async () => {
  const { worker, fill, open, draw, model } = await editing();
  open();
  worker.finishFill((await worker.filling.promise).id, proposal);
  const add = await screen.findByRole("button", { name: "Add 1 copy" });
  fireEvent.click(button("Select Part 1"), { shiftKey: true });
  add.click();
  draw();
  await screen.findByRole("region", { name: "Fill preview expired" });
  expect(fill.draft).toBeUndefined();
  expect(model.history.undo).toBe(false);
});

test("Fill reports a missing physical reference rather than substituting the viewport bed", async () => {
  const { model, controls, opener, plate } = await editing();
  const missing = { ...referenceVolume, volume: { ...referenceVolume.volume, heightMm: 0 } };
  const host = document.createElement("div");
  document.body.append(host);
  const fill = new FillControls(
    host,
    model.parts.placement,
    controls.placement,
    () => render(fill.notice(plate), host),
    missing,
  );
  fill.open(plate, opener);
  await within(host).findByRole("region", { name: "Reference bed unavailable" });
  expect(within(host).getByText("No printable area was checked.")).toBeDefined();
  host.remove();
});

const base: CopySource = {
  part: original,
  name: "Locked bracket",
  bounds: [
    [0, 0, 0],
    [1, 1, 1],
  ],
  start: 0,
  end: 1,
  transform: IDENTITY,
};

test("a mixed Fill review names locked originals and shows the exact counts of each proposed shape", () => {
  const source = { ...base, part: { ...original, index: 2 }, name: "Clip" };
  const other = { ...base, part: { ...original, index: 3 }, name: "Spacer" };
  const scene = {
    status: "ready",
    area: base.bounds,
    bed: referenceVolume.volume.outlineMm,
    bodies: [],
    occurrences: [],
  } as const;
  const draft: FillDraft = {
    scene,
    bounds: scene.area,
    bodies: [],
    count: 3,
    limited: false,
    apply: () => true,
    counts: [
      { part: source.part, count: 1 },
      { part: other.part, count: 2 },
    ],
  };
  const selected = [base, source, other];
  const host = document.createElement("div");
  document.body.append(host);
  render(
    fillPanel(
      { kind: "preview", draft, locked: [base], selected },
      { number: 1, name: "Fixture", items: 6 },
      selected,
      () => {},
      () => {},
    ),
    host,
  );
  expect(within(host).getByText("1 of Clip · 2 of Spacer")).toBeDefined();
  expect(within(host).getByText(/Locked bracket is locked/)).toBeDefined();
  fireEvent.click(within(host).getByRole("button", { name: "Cancel" }));
  host.remove();
});
