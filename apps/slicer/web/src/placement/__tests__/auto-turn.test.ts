import { expect, test } from "bun:test";
import { bodyId, type Geometry, type Transform, type ViewBody } from "@prism3d/shared/viewport";
import { IDENTITY } from "../../../../../../shared/web/src/viewport/geometry";
import { placedMeshBounds } from "../../open/placed-mesh-bounds";
import { projectTurns } from "../../open/turn-projection";
import { composePlacement } from "../affine";
import { estimateTurn } from "../auto-turn";
import { MAX_TURN_FACETS } from "../turn-surface";

const points = new Float32Array([0, 0, 0, 60, 0, 0, 60, 60, 0, 0, 60, 0, 0, 0, 10, 60, 0, 55, 60, 60, 55, 0, 60, 10]);
const triangles = new Uint32Array([
  0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7,
]);
const geometry = { points, triangles };
// The sloped roof faces down after this rotation; a side mirror does not change exposure.
const upended: Transform = [
  [-1, 0, 0],
  [0, -1, 0],
  [0, 0, -1],
  [150, 110, 55],
];
const upright: Transform = [IDENTITY[0], IDENTITY[1], IDENTITY[2], [90, 50, 0]];

function body(transform: Transform, mesh: Geometry = geometry): ViewBody {
  return { id: bodyId("ramp"), geometry: mesh, transform };
}

function estimate(transform: Transform, mesh: Geometry = geometry) {
  const bounds = placedMeshBounds(mesh, transform);
  if (!bounds) throw new Error("Missing ramp bounds");
  return estimateTurn([body(transform, mesh)], bounds);
}

test("Turn reduces exposed downward area deterministically and seats the rigid occurrence at its current XY center", () => {
  const turn = estimate(upended);
  if (!turn) throw new Error("Expected a correction");
  expect(turn.before).toBeCloseTo(3600, 8);
  expect(turn.after).toBe(0);
  expect(estimate(upended)).toEqual(turn);
  const corrected = composePlacement(turn.correction, upended);
  const bounds = placedMeshBounds(geometry, corrected);
  if (!bounds) throw new Error("Missing turned bounds");
  expect(bounds[0][2]).toBeCloseTo(0, 8);
  expect(bounds[0][0] + bounds[1][0]).toBeCloseTo(240, 8);
  expect(bounds[0][1] + bounds[1][1]).toBeCloseTo(160, 8);
  expect(estimate(corrected)).toBeNull();
  expect(estimate(upright)).toBeNull();
});

test("mirrored and reversed STL winding are scored from placed surfaces", () => {
  const reverse = Uint32Array.from(triangles).reverse();
  const soup = { points: Float32Array.from([...reverse].flatMap((i) => Array.from(points.slice(i * 3, i * 3 + 3)))) };
  const mirror: Transform = [IDENTITY[0], upended[1], upended[2], upended[3]];
  expect(estimate(mirror)?.before).toBeCloseTo(3600, 8);
  expect(estimate(upended, soup)).toEqual(estimate(upended));
});

test("Turn refuses open, invalid and over-budget meshes without mistaking them for a good orientation", () => {
  expect(estimate(upright, { points, triangles: triangles.slice(0, 3) })).toBeUndefined();
  expect(
    estimateTurn(
      [body(upright, { points, triangles: new Uint32Array(3 * (MAX_TURN_FACETS + 1)) })],
      [
        [0, 0, 0],
        [1, 1, 1],
      ],
    ),
  ).toBeUndefined();
  expect(estimate(upright, { points, triangles: Uint32Array.of(0, 1, 9) })).toBeUndefined();
});

test("the worker scores requested printable occurrences, but not others or unverified origins", () => {
  const part = {
    kind: "mesh" as const,
    id: "ramp",
    mesh: geometry,
    ref: { source: 0, plate: 1, index: 0 },
    name: "Ramp",
    origin: [0, 0] as const,
    printable: true,
    correction: upended,
  };
  const parts = [
    part,
    { ...part, ref: { ...part.ref, index: 1 }, correction: upright },
    { ...part, ref: { ...part.ref, index: 2 }, printable: false },
    { ...part, ref: { ...part.ref, index: 3 }, origin: null },
  ];
  const result = projectTurns(parts, ["0:1:0", "0:1:1", "0:1:2", "0:1:3"]);
  const turn = estimate(upended);
  if (!turn) throw new Error("Expected a correction");
  expect(result).toEqual({ edits: [{ ...turn, part: part.ref }], unchanged: 1, unverified: 2 });
  expect(projectTurns(parts, ["0:1:1"])?.edits).toEqual([]);
  expect(projectTurns(parts, ["0:1:1", "0:1:4"])).toBeUndefined();
  expect(projectTurns(parts, ["0:1:1", "0:1:1"])).toBeUndefined();
});
