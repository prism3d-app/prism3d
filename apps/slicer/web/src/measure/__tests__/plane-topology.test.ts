import { expect, test } from "bun:test";
import { bodyId, type ViewBody } from "@prism3d/shared/viewport";
import { CHUNK_CORNERS } from "../mesh-chunks";
import { planarRegion } from "../planar-region";
import { planeTopology } from "../plane-topology";

const roof = [0, 0, 0, 1, 0, 0, 0, 1, 0];
const neighbor = [1, 0, 0, 0, 0, 0, 0, -1, 0.03];
const far = [0, 0, 20, 1, 0, 20, 0, 1, 20];

function mesh(points: readonly number[]): ViewBody {
  return { id: bodyId("fixture"), geometry: { points: new Float32Array(points) } };
}

test("a dense search keeps the edge across a shallow dihedral and skips distant chunks", () => {
  const away = Array.from({ length: CHUNK_CORNERS / 3 }, () => far).flat();
  const part = mesh([...away, ...roof, ...neighbor]);
  const subset = planeTopology(part, [CHUNK_CORNERS], 2);
  if (!subset || subset === "limit") throw new Error("Expected a two-triangle topology");
  expect(subset.corners).toEqual([0]);
  expect(subset.body.geometry.points).toBe(part.geometry.points);
  expect(Array.from(subset.body.geometry.triangles ?? [])).toEqual(
    Array.from({ length: 6 }, (_, index) => CHUNK_CORNERS + index),
  );
  const face = planarRegion(subset.body, 0);
  expect(face?.triangles).toHaveLength(1);
  expect(face?.outline.some(({ sharp }) => !sharp)).toBe(true);
});

test("plate transforms preserve shared edges, and the size limit never returns a truncated topology", () => {
  const part: ViewBody = {
    ...mesh([...roof, ...neighbor, ...far]),
    transform: [
      [-2, 1, 0],
      [0, 2, 3],
      [0, 0, 1],
      [20, 50, 30],
    ],
  };
  const subset = planeTopology(part, [0], 2);
  if (!subset || subset === "limit") throw new Error("Expected a transformed topology");
  expect(Array.from(subset.body.geometry.triangles ?? [])).toEqual([0, 1, 2, 3, 4, 5]);
  expect(planeTopology(part, [0], 1)).toBe("limit");
  expect(planeTopology(part, [0, 6], 2)).toBeUndefined();
  expect(planeTopology(part, [], 2)).toBeUndefined();
  expect(planeTopology(mesh([0, 0, 0, 0, 0, 0, 0, 0, 0]), [0], 2)).toBeUndefined();
});
