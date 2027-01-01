import { expect, test } from "bun:test";
import type { BuildItem, PlacedPart } from "@prism3d/shared/three-mf";
import { IDENTITY } from "../../../../../../shared/web/src/viewport/geometry";
import { referenceVolume } from "../../physical-target/reference-volume";
import { projectArrangement } from "../arrange-projection";
import { partKey } from "../part-placements";
import type { Occurrence } from "../source-parts";

const volume = referenceVolume.volume;
const points = new Float32Array([0, 0, 0, 8, 0, 0, 0, 6, 0]);
const document = "3D/main.model";
const triangles = new Uint32Array([0, 1, 2]);

function leaf(x: number, index = 0): PlacedPart {
  return {
    component: index,
    document,
    id: index + 2,
    mirrored: false,
    name: null,
    type: "model",
    matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1, x, 50, 0],
    bounds: { lower: [x, 50, 0], upper: [x + 8, 56, 0] },
    mesh: {
      points,
      triangles,
      bounds: [new Float32Array([0, 0, 0]), new Float32Array([8, 6, 0])],
      attributes: new Map(),
      skippedFaces: new Uint32Array(),
    },
  };
}

function assembly(parts: BuildItem["parts"]): Occurrence {
  return {
    kind: "3mf",
    origin: [10, 20],
    printable: true,
    name: "Assembly",
    ref: { source: 0, plate: 1, index: 0 },
    item: {
      index: 0,
      id: 1,
      document,
      components: [],
      printable: true,
      mirrored: false,
      name: "Assembly",
      matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
      parts,
    },
  };
}

const object: Occurrence = {
  kind: "mesh",
  id: "mesh",
  ref: { source: 1, plate: 1, index: 0 },
  name: "Mesh",
  origin: [0, 0],
  printable: true,
  mesh: { points, triangles },
};

test("a component group is packed as one occurrence in machine coordinates", () => {
  const grouped = assembly([leaf(30), leaf(70, 1)]);
  const fixture = { ...object, correction: [IDENTITY[0], IDENTITY[1], IDENTITY[2], [0.5, 1, 0]] as const };
  const omitted = { ...object, origin: null, printable: false };
  expect(projectArrangement([grouped, fixture, omitted], [partKey(grouped.ref)], volume)).toEqual({
    edits: [{ part: grouped.ref, deltaMm: [-9.5, -29] }],
    arranged: 1,
    unplaced: [],
  });
});

test("an outlying component prevents moving just the rest of the assembly", () => {
  const grouped = assembly([leaf(30), leaf(310, 1)]);
  expect(projectArrangement([grouped], [partKey(grouped.ref)], volume)).toEqual({
    edits: [],
    arranged: 0,
    unplaced: [{ part: grouped.ref, name: "Assembly" }],
  });
});

test("no relocation is proposed around an obstacle with an unknown origin or invalid mesh", () => {
  const invalid = {
    ...object,
    ref: { ...object.ref, index: 1 },
    mesh: { points, triangles: new Uint32Array([4, 5, 6]) },
  };
  expect(projectArrangement([object, invalid], [partKey(object.ref)], volume)).toBeUndefined();
  const unknown = { ...assembly([leaf(30)]), origin: null };
  expect(projectArrangement([object, unknown], [partKey(object.ref)], volume)).toBeUndefined();
});

test("the worker refuses too many printable occurrences or expanded leaves", () => {
  const many = Array.from({ length: 257 }, (_, index) => ({ ...object, ref: { ...object.ref, index } }));
  expect(projectArrangement(many, [partKey(object.ref)], volume)).toBeUndefined();
  const group = assembly(Array.from({ length: 2_049 }, () => leaf(30)));
  expect(projectArrangement([group], [partKey(group.ref)], volume)).toBeUndefined();
});

test("a transformed assembly cannot exhaust the worker's vertex scan budget", () => {
  const repeated = leaf(30);
  const mesh = { ...repeated.mesh, triangles: new Uint32Array(60_000) };
  const group = {
    ...assembly(Array.from({ length: 101 }, () => ({ ...repeated, mesh }))),
    correction: [IDENTITY[0], IDENTITY[1], IDENTITY[2], [1, 0, 0]] as const,
  };
  expect(projectArrangement([group], [partKey(group.ref)], volume)).toBeUndefined();
});
