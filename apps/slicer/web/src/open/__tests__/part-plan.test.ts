import { expect, test } from "bun:test";
import { savePlan } from "../editable-plan";
import { type Plan, selectionKey } from "../editor-plan";
import { partKey } from "../part-placements";
import { bindOverrides } from "../part-plan";

const selection = { distributionId: "fixture", key: "same-profile", slots: 1 };
const profile = { distributionId: selection.distributionId, machine: {}, process: {}, filaments: [{}] };
const local = { walls: 3 };

test.each(["i01", "i9007199254740992", "i0.p9007199254740992.f0", "i0.p0.f01"])(
  "native target %s cannot be bound to an editor occurrence",
  (id) => {
    expect(bindOverrides({ ...profile, local: { [id]: local } }, 1)).toBeUndefined();
  },
);

test("plain inputs refuse settings that do not address a real body or the source group", () => {
  expect(bindOverrides({ ...profile, local: { i0: local } }, null, 1)).toBeUndefined();
  for (const id of ["i1", "i0.p2.f0", "i0.p0.f1"]) {
    expect(bindOverrides({ ...profile, local: { [id]: local } }, 1, 2)).toBeUndefined();
  }
  expect(bindOverrides({ ...profile, local: { i0: local } }, 1, 50_000)).toBeUndefined();
});

test("the writer refuses ambiguous bindings and budgets replicated settings before packing", () => {
  const ref = { source: 0, plate: 1, index: 0 };
  const entry = { ref, values: local };
  const targets = new Map([[partKey(ref), { kind: "3mf" as const, item: 3, printable: true, leaves: 1 }]]);
  const plan = (entries: readonly (typeof entry)[]): Plan => ({
    selection,
    edits: { materials: [0], layerHeights: [] },
    settings: new Map([[selectionKey(selection), { ...profile, local: entries }]]),
  });
  expect(savePlan(plan([entry, entry]), targets, { remaining: 1024 })).toBeUndefined();
  expect(() => savePlan(plan([entry]), targets, { remaining: 1 })).toThrow("too-large");
});
