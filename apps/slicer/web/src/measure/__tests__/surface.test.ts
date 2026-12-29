import { expect, test } from "bun:test";
import { bodyId, type Sight, type ViewBody } from "@prism3d/shared/viewport";
import { readFeatures } from "../feature-reading";
import { type SurfacePoint, surfacePicker } from "../surface";

const top: Sight = {
  scale: 1,
  toward: [0, 0, 1],
  place: (point) => point,
  under: (x, y) => [x, y, 0],
};

function picker(bodies: readonly ViewBody[]) {
  const result = surfacePicker(bodies);
  if (result.status !== "ready") throw new Error(`Expected pickable triangles, got ${result.status}`);
  return (x: number, y: number) => result.pick(top, { x, y });
}

const triangle = (id: string, points: readonly number[]): ViewBody => ({
  id: bodyId(id),
  geometry: { points: new Float32Array(points) },
});
const point = (surface: SurfacePoint) => ({ kind: "point" as const, ...surface });

test("3MF occurrence transforms apply to clicked locations and to triangle planes", () => {
  const model: ViewBody = {
    id: bodyId("3mf:0:0"),
    geometry: {
      points: new Float32Array([0, 0, 0, 12, 0, 0, 0, 12, 0, 24, 0, 0, 12, 12, 12]),
      // The second triangle reverses winding. Angle still uses the smaller angle between the planes.
      triangles: new Uint32Array([0, 1, 2, 1, 4, 3]),
    },
    transform: [
      [0, 2, 0],
      [-2, 0, 0],
      [0, 0, 1],
      [30, 20, 4],
    ],
  };
  const pick = picker([model]);
  const a = pick(24, 26);
  const b = pick(24, 50);
  expect(a?.position).toEqual([24, 26, 4]);
  expect(b?.position).toEqual([24, 50, 7]);
  if (!a || !b) throw new Error("Expected two clicked surface points");
  const [distance, angle] = readFeatures([point(a), point(b)]);
  expect(distance?.kind).toBe("distance");
  expect(distance?.value).toBeCloseTo(24.186773, 5);
  expect(angle?.kind).toBe("angle");
  expect(angle?.value).toBeCloseTo(26.565051, 5);
});

test("the frontmost intersected triangle wins, even behind the target plane and inside another mesh's bounds", () => {
  const far = triangle("far", [0, 0, -8, 10, 0, -8, 0, 10, -8]);
  const near = triangle("near", [0, 0, -2, 0, 10, -2, 10, 0, -2]);
  const boundsOnly = triangle("bounds-only", [0, 0, 8, 4, 0, 8, 0, 4, 8]);
  const hidden = { ...triangle("hidden", [0, 0, 1, 10, 0, 1, 0, 10, 1]), visible: false };
  const grid: ViewBody = {
    id: bodyId("grid"),
    geometry: { lines: true, points: new Float32Array([0, 3, 0, 10, 3, 0]) },
  };
  const pick = picker([near, hidden, far, boundsOnly, grid]);
  expect(pick(3, 3)).toEqual({ position: [3, 3, -2], normal: [0, 0, -1] });
  expect(pick(1, 1)?.position).toEqual([1, 1, 8]);
  expect(pick(8, 8)).toBeNull();
});

test("a nearly collinear triangle still yields a clicked point but no reliable plane angle", () => {
  const pick = picker([
    triangle("thin", [0, 0, 1, 4, 0, 1, 2, 1e-9, 1]),
    triangle("flat", [5, 0, 1, 9, 0, 1, 5, 4, 1]),
  ]);
  const a = pick(2, 2e-10);
  const b = pick(6, 2);
  expect(a?.position).toEqual([2, 2e-10, 1]);
  expect(a?.normal).toBeNull();
  if (!a || !b) throw new Error("Expected two clicked surface points");
  expect(readFeatures([point(a), point(b)])).toEqual([{ kind: "distance", value: Math.hypot(4, 1.9999999998) }]);
});

test("an over-budget visible plate is unavailable rather than measuring a partial set of instances", () => {
  const geometry = { points: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), triangles: new Uint32Array(3 * 60_000) };
  const instance = { id: bodyId("1"), geometry };
  const duplicate = { ...instance, id: bodyId("2") };
  expect(surfacePicker([instance, duplicate])).toEqual({ status: "too-dense" });
  expect(surfacePicker([instance, { ...duplicate, visible: false }]).status).toBe("ready");
  expect(surfacePicker([])).toEqual({ status: "empty" });
});
