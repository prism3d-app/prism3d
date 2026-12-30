import { describe, expect, test } from "bun:test";
import { isWatertight, scaled, welded } from "../mesh";
import { box } from "./fixtures";

describe("welding the engine's mesh", () => {
  test("a box drawn face by face becomes eight points and twelve triangles", () => {
    const mesh = welded(box([10, 20, 30]));
    expect(mesh.points.length / 3).toBe(8);
    expect(mesh.triangles.length / 3).toBe(12);
  });

  test("a triangle whose corners meet in one place is left out", () => {
    const sliver = { points: new Float32Array([0, 0, 0, 0, 0, 0, 5, 0, 0]), triangles: new Uint32Array([0, 1, 2]) };
    expect(welded(sliver).triangles.length).toBe(0);
  });

  test("negative zero and zero are the same place", () => {
    const mesh = { points: new Float32Array([0, 0, 0, -0, 0, 0]), triangles: new Uint32Array([]) };
    expect(welded(mesh).points.length / 3).toBe(1);
  });
});

describe("whether a mesh closes a volume", () => {
  test("a welded box does", () => {
    expect(isWatertight(welded(box([10, 20, 30])))).toBe(true);
  });

  test("a box drawn face by face does not until it is welded", () => {
    expect(isWatertight(box([10, 20, 30]))).toBe(false);
  });

  test("a box with one triangle missing does not", () => {
    const { points, triangles } = welded(box([10, 20, 30]));
    expect(isWatertight({ points, triangles: triangles.slice(3) })).toBe(false);
  });

  test("a box with one triangle facing inward does not", () => {
    const { points, triangles } = welded(box([10, 20, 30]));
    const flipped = triangles.slice();
    flipped.set([triangles[1] ?? 0, triangles[0] ?? 0], 0);
    expect(isWatertight({ points, triangles: flipped })).toBe(false);
  });

  test("a box with one triangle twice does not", () => {
    const { points, triangles } = welded(box([10, 20, 30]));
    expect(isWatertight({ points, triangles: new Uint32Array([...triangles, ...triangles.slice(0, 3)]) })).toBe(false);
  });

  test("nothing at all does not", () => {
    expect(isWatertight({ points: new Float32Array(), triangles: new Uint32Array() })).toBe(false);
  });
});

describe("another unit", () => {
  test("a 25.4 mm box is 1 inch", () => {
    const inches = scaled(box([25.4, 25.4, 25.4]), 1 / 25.4);
    expect(Math.max(...inches.points)).toBeCloseTo(1, 6);
  });

  test("millimetres are left as they are", () => {
    const mesh = box([1, 2, 3]);
    expect(scaled(mesh, 1)).toBe(mesh);
  });
});
