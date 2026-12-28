import { describe, expect, test } from "bun:test";
import type { Body, MeasurePart, Point } from "../engine";
import { circle, engine, rectangle } from "./model";

const box = (step: string, x: number, y = 0, z = 0) =>
  engine.extrude(step, rectangle({ x, y, width: 10, depth: 10, z }), 10);

function partAt(body: Body, kind: MeasurePart["kind"], point: Point): MeasurePart {
  const { faces, edges, corners } = engine.topology(body);
  const parts = { face: faces, edge: edges, corner: corners };
  const index = parts[kind].findIndex(({ centre }) =>
    centre.every((value, axis) => Math.abs(value - (point[axis] ?? Number.NaN)) < 1e-6),
  );
  if (index < 0) throw new Error(`No ${kind} at ${point.join(", ")}`);
  return { body, kind, index };
}

test("both drawn rims of a cylinder measure their circumference, not the seam or display segments", () => {
  const body = engine.extrude("s_post", circle(0, 0, 3), 10);
  const { lines } = engine.draw(body, 0.5);
  expect(lines.edges).toHaveLength(2);
  for (const index of lines.edges.keys()) expect(engine.edgeLength(body, index)).toBeCloseTo(6 * Math.PI, 6);
  expect(engine.edgeLength(body, 2)).toBeUndefined();
});

describe("minimum distance between finite parts", () => {
  const base = box("s_base", 0);
  const far = box("s_far", 13);

  test("finds the gap between coplanar faces on different bodies", () => {
    const first = partAt(base, "face", [5, 5, 10]);
    const second = partAt(far, "face", [18, 5, 10]);
    expect(engine.shortestDistance(first, second)).toBeCloseTo(3, 6);
  });

  test("finds the gap between collinear edge segments, not their extensions", () => {
    const first = partAt(base, "edge", [5, 0, 10]);
    const second = partAt(far, "edge", [18, 0, 10]);
    expect(engine.shortestDistance(first, second)).toBeCloseTo(3, 6);
  });

  test("measures the radial gap between two offset cylindrical faces", () => {
    const post = engine.extrude("s_post", circle(0, 0, 3), 10);
    const other = engine.extrude("s_other", circle(8, 1, 2, 1), 5);
    const first = partAt(post, "face", [0, 0, 5]);
    const second = partAt(other, "face", [8, 1, 3.5]);
    expect(engine.shortestDistance(first, second)).toBeCloseTo(Math.sqrt(65) - 5, 6);
  });

  test("measures from a corner to the closest point on a circular edge in either order", () => {
    const post = engine.extrude("s_post", circle(0, 0, 3), 5);
    const probe = box("s_probe", 3, 4, 5);
    const rim = partAt(post, "edge", [0, 0, 5]);
    const corner = partAt(probe, "corner", [3, 4, 5]);
    expect(engine.shortestDistance(corner, rim)).toBeCloseTo(2, 6);
    expect(engine.shortestDistance(rim, corner)).toBeCloseTo(2, 6);
  });

  test("measures from above a hole to its rim instead of the face's underlying plane", () => {
    const tool = engine.extrude("s_hole", circle(5, 5, 2, -1), 12);
    const [drilled] = engine.combine("cut", base, tool);
    if (!drilled) throw new Error("The drilled body is missing");
    const probe = box("s_probe", 5, 5, 13);
    const corner = partAt(probe, "corner", [5, 5, 13]);
    const top = partAt(drilled, "face", [5, 5, 10]);
    expect(engine.shortestDistance(corner, top)).toBeCloseTo(Math.sqrt(13), 6);
  });

  test("returns zero for an edge touching a face on another body", () => {
    const touching = box("s_touching", 10);
    const edge = partAt(touching, "edge", [10, 5, 10]);
    const face = partAt(base, "face", [5, 5, 10]);
    expect(engine.shortestDistance(edge, face)).toBe(0);
  });

  test("returns zero when an edge crosses the interior of a face on another body", () => {
    const crossing = box("s_crossing", 4, 6, 5);
    const edge = partAt(crossing, "edge", [4, 6, 10]);
    const face = partAt(base, "face", [5, 5, 10]);
    expect(engine.shortestDistance(edge, face)).toBe(0);
  });

  test("measures zero within kernel tolerance where two circular edges cross", () => {
    const one = engine.extrude("s_one", circle(0, 0, 3), 5);
    const two = engine.extrude("s_two", circle(4, 1, 3), 5);
    const first = partAt(one, "edge", [0, 0, 5]);
    const second = partAt(two, "edge", [4, 1, 5]);
    expect(engine.shortestDistance(first, second)).toBeCloseTo(0, 6);
  });

  test("measures between corners on the same body", () => {
    const first = partAt(base, "corner", [0, 0, 0]);
    const second = partAt(base, "corner", [10, 10, 10]);
    expect(engine.shortestDistance(first, second)).toBeCloseTo(Math.sqrt(300), 6);
  });
});

test("rejects invalid picks without invalidating later measurements", () => {
  const post = engine.extrude("s_post", circle(0, 0, 3), 5);
  const rim = partAt(post, "edge", [0, 0, 5]);
  const cap = partAt(post, "face", [0, 0, 5]);
  for (const index of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 100]) {
    expect(engine.edgeLength(post, index)).toBeUndefined();
    expect(engine.shortestDistance(rim, { ...cap, index })).toBeUndefined();
  }
  expect(engine.shortestDistance(rim, { body: post, kind: "corner", index: 0 })).toBeUndefined();
  const unowned = { handle: post.handle };
  expect(engine.edgeLength(unowned, rim.index)).toBeUndefined();
  const released = box("s_gone", 0);
  engine.release(released);
  expect(engine.edgeLength(released, 0)).toBeUndefined();
  expect(engine.shortestDistance({ ...rim, body: released }, cap)).toBeUndefined();
  expect(engine.shortestDistance(rim, cap)).toBe(0);
});
