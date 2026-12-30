import { expect, test } from "bun:test";
import { sightOf, type Vector } from "@prism3d/shared/viewport";
import { pickBox } from "../box";
import type { Model, Picked } from "../parts";
import { drawn, hole, looking, partAt, plate } from "./models";

const at = (x: number, y: number) => ({ x, y });
const top = looking("top");
const plateModels = drawn([plate]);
const topFace = partAt(plateModels, "face", [20, 10, 10]);

test("a left-to-right box encloses the whole face; a right-to-left box selects the part it crosses", () => {
  expect(pickBox(plateModels, top, at(200, 400), at(600, 200))).toEqual([topFace]);
  expect(pickBox(plateModels, top, at(220, 220), at(350, 330))).toEqual([]);
  expect(pickBox(plateModels, top, at(350, 330), at(220, 220))).toEqual([topFace]);
});

test("crossing the hole in a face does not select that face", () => {
  const drilled = drawn([plate, hole]);
  expect(pickBox(drilled, top, at(515, 315), at(485, 285))).toEqual([]);
});

test("a visible face behind a hole can be picked, but not where the face above covers it", () => {
  const lid = drawn(
    [
      { ...plate, z: 20 },
      { id: "s_hole", do: "cut", x: 30, y: 10, z: 19, radius: 4, height: 20 },
    ],
    ["lid"],
  );
  const both = [...plateModels, ...lid];
  expect(pickBox(both, top, at(515, 315), at(485, 285))).toEqual([topFace]);
  const lidTop = partAt(lid, "face", [(20 * 800 - 30 * Math.PI * 16) / (800 - Math.PI * 16), 10, 30]);
  expect(pickBox(both, top, at(410, 310), at(390, 290))).toEqual([lidTop]);
});

test("hidden bodies neither select nor obscure other bodies", () => {
  const lid = drawn([{ ...plate, z: 20 }], ["lid"]).map((model) => ({ ...model, isHidden: true }));
  expect(pickBox(lid, top, at(200, 200), at(600, 400))).toEqual([]);
  expect(pickBox([...plateModels, ...lid], top, at(200, 200), at(600, 400))).toEqual([topFace]);
});

test("body containment uses the full projection and crossing returns a body once", () => {
  const body: { readonly body: string; readonly kind: "body"; readonly index: 0 } = {
    body: "s_plate/1",
    kind: "body",
    index: 0,
  };
  expect(pickBox(plateModels, top, at(199, 199), at(601, 401), "body")).toEqual([body]);
  expect(pickBox(plateModels, top, at(200, 200), at(400, 400), "body")).toEqual([]);
  expect(pickBox(plateModels, top, at(400, 400), at(200, 200), "body")).toEqual([body]);
  const lid = drawn([{ ...plate, z: 20 }], ["lid"]);
  expect(pickBox([...plateModels, ...lid], top, at(199, 199), at(601, 401), "body")).toEqual([
    { ...body, body: "lid" },
  ]);
});

test("corner picking returns only the exposed corner of a solid, even at a box boundary", () => {
  expect(pickBox(plateModels, top, at(200, 200), at(230, 230), "corner")).toEqual([
    partAt(plateModels, "corner", [0, 20, 10]),
  ]);
});

// A 1 px/mm top view with the world origin at canvas (0, 0).
const sight = sightOf(
  { angles: [-Math.PI / 2, Math.PI / 2], target: [0, 0, 0], scale: 1, offset: [-50, 50] },
  [100, 100],
);
const world = ([x, y, z]: Vector): Vector => [x, -y, z];

function sheet(
  body: string,
  vertices: readonly Vector[],
  indices: readonly number[],
  edges: readonly Vector[] = [],
): Model {
  return {
    id: body,
    mesh: { points: new Float32Array(vertices.flatMap(world)), triangles: Uint32Array.from(indices) },
    parts: {
      faces: [{ face: 0, first: 0, count: indices.length / 3 }],
      forms: [{ kind: "flat", normal: [0, 0, 1] }],
      topology: { faces: [{ centre: [0, 0, 0], names: [] }], edges: [], corners: [] },
      lines: {
        points: new Float32Array(edges.flatMap(world)),
        edges: edges.length ? [{ first: 0, count: edges.length / 2 }] : [],
        smooth: [],
        curves: [],
      },
    },
    isHidden: false,
  };
}

const patch = (body: string, left: number, right: number, z: number) =>
  sheet(
    body,
    [
      [left, 0, z],
      [right, 0, z],
      [right, 12, z],
      [left, 12, z],
    ],
    [0, 1, 2, 0, 2, 3],
  );
const triangle = sheet(
  "triangle",
  [
    [0, 0, 0],
    [20, 0, 0],
    [0, 20, 0],
  ],
  [0, 1, 2],
  [
    [20, 0, 0],
    [0, 20, 0],
  ],
);
const triangleFace: Picked = { body: "triangle", kind: "face", index: 0 };
const triangleEdge: Picked = { body: "triangle", kind: "edge", index: 0 };

test("containment does not ignore the part of a face hidden outside the box", () => {
  const front = patch("front", 6, 20, 1);
  const saved = { id: front.id, mesh: front.mesh, isHidden: false };
  const models = [triangle, saved];
  expect(pickBox(models, sight, at(0, 0), at(6, 20))).toEqual([]);
  expect(pickBox(models, sight, at(6, 20), at(0, 0))).toEqual([triangleFace]);
});

test("crossing uses triangles and segments, not their bounding rectangles", () => {
  expect(pickBox([triangle], sight, at(19, 19), at(16, 16))).toEqual([]);
  expect(pickBox([triangle], sight, at(19, 19), at(16, 16), "edge")).toEqual([]);
  // The box touches the diagonal at (10, 10), not a mesh vertex.
  expect(pickBox([triangle], sight, at(12, 12), at(10, 10))).toEqual([triangleFace]);
  expect(pickBox([triangle], sight, at(12, 12), at(10, 10), "edge")).toEqual([triangleEdge]);
  expect(pickBox([triangle], sight, at(8, 8), at(12, 12), "edge")).toEqual([]);
});

test("a saved mesh can hide only the crossed portion of an otherwise exposed edge", () => {
  const cover = patch("cover", 8, 12, 1);
  const saved = { id: cover.id, mesh: cover.mesh, isHidden: false };
  expect(pickBox([triangle, saved], sight, at(11, 11), at(9, 9), "edge")).toEqual([]);
  expect(pickBox([triangle, saved], sight, at(15, 8), at(13, 4), "edge")).toEqual([triangleEdge]);
  expect(pickBox([saved], sight, at(14, 13), at(6, -1))).toEqual([]);
});

test("several saved triangles can cover a region completely, or leave a narrow exposed slit", () => {
  const saved = ({ id, mesh, isHidden }: Model): Model => ({ id, mesh, isHidden });
  const left = saved(patch("left", 0, 8, 1));
  const right = saved(patch("right", 8, 15, 1));
  expect(pickBox([triangle, left, right], sight, at(14, 5), at(2, 2))).toEqual([]);
  const slit = saved(patch("right", 8.01, 15, 1));
  expect(pickBox([triangle, left, slit], sight, at(14, 5), at(2, 2))).toEqual([triangleFace]);
});

test("coincident bodies select the one drawn on top", () => {
  const above = { ...triangle, id: "above" };
  expect(pickBox([triangle, above], sight, at(15, 4), at(5, 2))).toEqual([{ ...triangleFace, body: "above" }]);
});

test("the nearer sheet changes where two projected surfaces cross in depth", () => {
  const ramp = sheet(
    "ramp",
    [
      [0, 0, -10],
      [20, 0, 10],
      [0, 20, -10],
    ],
    [0, 1, 2],
  );
  const models = [triangle, ramp];
  expect(pickBox(models, sight, at(8, 4), at(5, 2))).toEqual([triangleFace]);
  expect(pickBox(models, sight, at(15, 4), at(12, 2))).toEqual([{ ...triangleFace, body: "ramp" }]);
  expect(pickBox(models, sight, at(15, 4), at(5, 2))).toEqual([triangleFace, { ...triangleFace, body: "ramp" }]);
});

test("a crossing finds an exposed triangle deep in a tessellation without selecting its covered neighbour", () => {
  const positions: Vector[] = [];
  const indices: number[] = [];
  for (let tile = 0; tile < 80; tile += 1) {
    const x = tile * 2;
    positions.push([x, 0, 0], [x + 1, 0, 0], [x, 1, 0]);
    indices.push(tile * 3, tile * 3 + 1, tile * 3 + 2);
  }
  const tiles = sheet("tiles", positions, indices);
  const cover = patch("cover", 154, 155, 1);
  const saved = { id: cover.id, mesh: cover.mesh, isHidden: false };
  const models = [tiles, saved];
  expect(pickBox(models, sight, at(154.5, 0.4), at(154.1, 0.1))).toEqual([]);
  expect(pickBox(models, sight, at(156.5, 0.4), at(156.1, 0.1))).toEqual([{ ...triangleFace, body: "tiles" }]);
});
