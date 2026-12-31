import { expect, test } from "bun:test";
import type { Transform, Vector } from "@prism3d/shared/viewport";
import { IDENTITY, place } from "../../../../../../shared/web/src/viewport/geometry";
import type { Triangle } from "../../measure/mesh-triangles";
import { layFlat } from "../lay-flat";

const a: Vector = [2, 3, 4];
const b: Vector = [12, 3, 4];
const c: Vector = [2, 9, 4];
const d: Vector = [5, 5, 10];
const face: Triangle = [a, b, c];
const anchor: Vector = [4, 4, 4];
const tetra = {
  points: new Float32Array([a, b, c, d].flat()),
  triangles: new Uint32Array([0, 1, 2, 0, 3, 1, 1, 3, 2, 0, 2, 3]),
};

function fixture(placement: Transform) {
  const patch: Triangle = [place(a, placement), place(b, placement), place(c, placement)];
  const grabbed = place(anchor, placement);
  return { face: [patch], anchor: grabbed, bodies: [{ geometry: tetra, transform: placement }] };
}

const placements: readonly Transform[] = [
  [
    [1, 0, 0],
    [0, 0, 1],
    [0, -1, 0],
    [20, 24, 5],
  ],
  [
    [-2, 0, 0],
    [0, 2, 2],
    [0, -3, 3],
    [0, 0, 0],
  ],
  [
    [1, 0, 0],
    [0, -1, 0],
    [0, 0, -1],
    [0, 34, 26],
  ],
  IDENTITY,
];
test.each(placements.map((placement) => [placement] as const))(
  "lay-flat seats the selected face without shifting the picked XY position",
  (placement) => {
    const input = fixture(placement);
    const result = layFlat(input);
    if (result.status !== "ready") throw new Error(`Expected placement, got ${result.status}`);
    const seated = place(input.anchor, result.correction);
    expect(seated[0]).toBeCloseTo(input.anchor[0], 10);
    expect(seated[1]).toBeCloseTo(input.anchor[1], 10);
    expect(seated[2]).toBeCloseTo(0, 10);
    const heights = face.map((point) => place(place(point, placement), result.correction)[2]);
    expect(Math.max(...heights.map(Math.abs))).toBeLessThan(1e-9);
    expect(place(place(d, placement), result.correction)[2]).toBeGreaterThanOrEqual(6);
    expect(input.bodies[0]?.geometry).toBe(tetra);
  },
);

test("an already seated part and reversed winding have the same result", () => {
  const placement: Transform = [IDENTITY[0], IDENTITY[1], IDENTITY[2], [0, 0, -4]];
  const input = fixture(placement);
  expect(layFlat(input)).toEqual({ status: "unchanged" });
  const flipped: Triangle = [place(a, placement), place(c, placement), place(b, placement)];
  expect(layFlat({ ...input, face: [flipped] })).toEqual({ status: "unchanged" });
});

test("curved, degenerate or detached face selections never produce a transform", () => {
  const input = fixture(IDENTITY);
  expect(layFlat({ ...input, face: [face, [b, c, d]] })).toEqual({ status: "refused", reason: "not-planar" });
  expect(layFlat({ ...input, face: [[a, a, a]] })).toEqual({ status: "refused", reason: "invalid-face" });
  expect(layFlat({ ...input, anchor: [anchor[0], anchor[1], 5] })).toEqual({ status: "refused", reason: "not-planar" });
  expect(layFlat({ ...input, anchor: [Infinity, 0, 0] })).toEqual({ status: "refused", reason: "invalid-face" });
});

test("a selected plane that cuts another leaf cannot safely seat an assembly", () => {
  const input = fixture(IDENTITY);
  const extra = { geometry: tetra, transform: [IDENTITY[0], IDENTITY[1], IDENTITY[2], [0, 0, -1]] as Transform };
  expect(layFlat({ ...input, bodies: [...input.bodies, extra] })).toEqual({
    status: "refused",
    reason: "unsupported-face",
  });
  expect(layFlat({ ...input, bodies: [] })).toEqual({ status: "refused", reason: "unsupported-face" });
  const invalid = { geometry: { points: new Float32Array([0, 0, 0, 1, 0, 0, 0, NaN, 0]) } };
  expect(layFlat({ ...input, bodies: [invalid] })).toEqual({ status: "refused", reason: "invalid-geometry" });
  const line = { geometry: { points: new Float32Array([0, 0, 0, 1, 0, 0]), lines: true } } as const;
  expect(layFlat({ ...input, bodies: [line] })).toEqual({ status: "refused", reason: "invalid-geometry" });
});
