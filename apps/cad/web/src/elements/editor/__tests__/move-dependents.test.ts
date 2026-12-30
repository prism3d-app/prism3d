import { expect, test } from "bun:test";
import { EMPTY_DESIGN, type Step } from "../../../design/design";
import { moveConflict, moveReferences } from "../move-dependents";

const circle = { shape: "circle", plane: "xy", x: "5 mm", y: "7 mm", diameter: "4 mm" } as const;
const reference = { kind: "item", step: "s_ring", item: "rim" } as const;
const center = { kind: "concentric", item: "rim", target: reference } as const;
const match = { kind: "equalRadius", item: "rim", target: reference } as const;
const sketch = (id: string, input: Step["input"]): Step => ({
  type: "sketch",
  version: 16,
  enabled: true,
  name: id,
  madeBy: "person",
  id,
  input,
});
const ring = sketch("s_ring", circle);
const linked = { ...circle, x: "0 mm", diameter: "8 mm", links: [center, match] };
const follower = sketch("s_copy", linked);
const tangent = sketch("s_line", {
  plane: "xy",
  shape: "line",
  x: "0 mm",
  y: "0 mm",
  segments: [{ id: "base", length: "12 mm", angle: "0 deg" }],
  links: [{ kind: "tangent", item: "base", side: "left", target: { ...reference, step: follower.id } }],
});

test("only resolved reference geometry appears in Move, once per item", () => {
  const design = { ...EMPTY_DESIGN, steps: [ring, follower] };
  expect(moveReferences(design, linked)).toEqual([{ kind: "circle", item: "rim", centre: [5, 7], radius: 2 }]);
  const next = { ...circle, links: [{ ...center, target: { ...reference, step: follower.id } }] };
  expect(moveReferences(design, next)).toEqual(moveReferences(design, linked));
  expect(moveReferences(EMPTY_DESIGN, linked)).toEqual([]);
});

test("only a new failure on an active dependency blocks a move, even across multiple previews", () => {
  const design = { ...EMPTY_DESIGN, steps: [ring, follower, tangent] };
  const offEnd = { ...circle, x: "13 mm" };
  expect(moveConflict(design, ring, offEnd)).toBe(tangent);
  expect(moveConflict(design, ring, { ...circle, x: "8 mm" })).toBeUndefined();
  expect(moveConflict(design, ring, offEnd)).toBe(tangent);
  expect(
    moveConflict({ ...design, steps: [ring, follower, { ...tangent, enabled: false }] }, ring, offEnd),
  ).toBeUndefined();
  const broken = { ...tangent, input: { ...tangent.input, x: "24 mm" } };
  expect(moveConflict({ ...design, steps: [ring, follower, broken] }, ring, offEnd)).toBeUndefined();
  expect(moveConflict(design, undefined, offEnd)).toBeUndefined();
});
