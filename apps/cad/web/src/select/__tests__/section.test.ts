import { expect, test } from "bun:test";
import type { Mesh } from "@prism3d/shared/cad/result";
import type { Vector } from "@prism3d/shared/viewport";
import { pickBox } from "../box";
import type { PickView } from "../parts";
import { partsAt, pickAt } from "../pick";
import { drawn, looking, partAt, plate } from "./models";

const models = drawn([plate]);
const top = looking("top");
const corner = looking("corner");
const face = partAt(models, "face", [20, 10, 10]);
const bottom = partAt(models, "face", [20, 10, 0]);
const edge = partAt(models, "edge", [20, 0, 10]);
const tip = partAt(models, "corner", [0, 0, 10]);
const point = (world: Vector, sight = top) => {
  const [x, y] = sight.place(world);
  return { x, y, pointer: "mouse" } as const;
};

function capAt([left, bottom, z]: Vector, [right, top]: readonly [number, number]): Mesh {
  return {
    points: new Float32Array([left, bottom, z, right, bottom, z, right, top, z, left, top, z]),
    triangles: new Uint32Array([0, 1, 2, 0, 2, 3]),
  };
}

const horizontal: PickView = { clip: { normal: [0, 0, 1], offset: 5 } };
const vertical: PickView = { clip: { normal: [1, 0, 0], offset: 19.75 } };
const capped: PickView = { ...horizontal, caps: [capAt([0, 0, 5], [40, 20])] };

test("a face pick rejects the removed hit, not every face of the cut body", () => {
  const at = point([20, 10, 5]);
  expect(pickAt(models, top, at, "face", horizontal)).toEqual(bottom);
  expect(pickAt(models, top, at, "face")).toEqual(face);
});

test("a face lying on the clip plane stays pickable from an oblique view", () => {
  const boundary: PickView = { clip: { normal: [0, 0, 1], offset: 0 } };
  for (const x of [4, 11, 18, 25, 32]) {
    expect(pickAt(models, corner, point([x, 8, 0], corner), "face", boundary)).toEqual(bottom);
  }
});

test("the nearest point on an edge comes from its kept segment, including the cut endpoint", () => {
  expect(pickAt(models, top, point([20, 0, 10]), "edge", vertical)).toEqual(edge);
  expect(pickAt(models, top, point([21, 0, 10]), "edge", vertical)).toBeUndefined();
});

test("only corners on the kept side or on the clip plane can be picked", () => {
  const boundary: PickView = { clip: { normal: [1, 0, 0], offset: 0 } };
  expect(pickAt(models, corner, point([0, 0, 10], corner), "corner", boundary)).toEqual(tip);
  expect(pickAt(models, corner, point([40, 0, 10], corner), "corner", boundary)).toBeUndefined();
});

test("a cap stops a face or body pick without becoming a selectable face itself", () => {
  const at = point([20, 10, 5]);
  expect(pickAt(models, top, at, undefined, capped)).toBeUndefined();
  expect(pickAt(models, top, at, "face", capped)).toBeUndefined();
  expect(pickAt(models, top, at, "body", capped)).toBeUndefined();
});

test("a cap hides corners and edges even when they are less than one projected pixel behind it", () => {
  const lowCap: PickView = {
    clip: { normal: [0, 0, 1], offset: 0.05 },
    caps: [capAt([0, 0, 0.05], [40, 20])],
  };
  expect(pickAt(models, top, point([0, 0, 0]), "corner", lowCap)).toBeUndefined();
  expect(pickAt(models, top, point([20, 0, 0]), "edge", lowCap)).toBeUndefined();
});

test("the context menu looks through a cap but offers only kept topology", () => {
  expect(partsAt(models, top, point([20, 10, 5]), capped)).toEqual([bottom]);
  expect(partsAt(models, corner, point([40, 0, 10], corner), vertical)).toEqual([]);
  expect(partsAt(models, top, point([21, 0, 10]), vertical)).toEqual([]);
});

test("a face tool gets the front curved wall, not the flat face behind it", () => {
  const post = drawn([{ id: "s_post", do: "join", x: 20, y: 10, z: 10, radius: 9, height: 10 }], ["post"]);
  const wall = partAt(post, "face", [20, 10, 15]);
  const at = point([24.5, 2.21, 14], corner);
  const view: PickView = { clip: { normal: [0, 0, 1], offset: 16 } };
  expect(pickAt([...models, ...post], corner, at, "face", view)).toEqual(wall);
  expect(partsAt([...models, ...post], corner, at, view)).toContainEqual(face);
});

test("a crossing box must touch the kept portion of a face or edge, not the removed portion", () => {
  const cross = (left: number, right: number, kind: "edge" | "face") =>
    pickBox(models, top, point([right, -1, 0]), point([left, 2, 0]), kind, vertical);
  expect(cross(21, 23, "face")).toEqual([]);
  expect(cross(21, 23, "edge")).toEqual([]);
  expect(cross(18, 19, "face")).toEqual([face]);
  expect(cross(18, 19, "edge")).toEqual([edge]);
});

test("a containment box encloses only the kept footprint of the face", () => {
  expect(pickBox(models, top, point([0, 0, 0]), point([19.75, 20, 0]), "face", vertical)).toEqual([face]);
});

test("only the kept footprint of a cut face obscures a box pick behind it", () => {
  const sloping: PickView = { clip: { normal: [1, 0, 1], offset: 20 } };
  const cross = (left: number, right: number) =>
    pickBox(models, top, point([right, 8, 0]), point([left, 12, 0]), "face", sloping);
  expect(cross(7, 9)).toEqual([face]);
  expect(cross(13, 17)).toEqual([bottom]);
  expect(cross(21, 23)).toEqual([]);
});

test("a box omits clipped corners without dropping the other corners on the body", () => {
  expect(pickBox(models, top, point([40, -1, 0]), point([-1, 1, 0]), "corner", vertical)).toEqual([tip]);
});

test("a cap masks box candidates behind it, but not those outside its footprint", () => {
  const partial: PickView = { ...horizontal, caps: [capAt([0, 0, 5], [20, 20])] };
  const cross = (left: number, right: number, kind: "face" | "body" | "edge" | "corner") =>
    pickBox(models, top, point([right, -1, 0]), point([left, 12, 0]), kind, partial);
  expect(cross(-1, 10, "face")).toEqual([]);
  expect(cross(-1, 10, "body")).toEqual([]);
  expect(cross(-1, 10, "edge")).toEqual([]);
  expect(cross(-1, 10, "corner")).toEqual([]);
  expect(cross(20, 30, "face")).toEqual([bottom]);
});
