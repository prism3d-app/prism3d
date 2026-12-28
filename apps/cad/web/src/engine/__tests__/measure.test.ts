import { describe, expect, test } from "bun:test";
import { type Body, EngineFailure, type MeasurePart, type Point } from "../engine";
import { measured } from "../measure";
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

test("measures the same analytic XYZ extents before and after drawing a coarse mesh", () => {
  const post = engine.extrude("s_post", { ...circle(4, -7, 3, 2), plane: "xz" }, -11);
  const before = engine.bodySize(post);
  if (before === undefined) throw new Error("The post has no measured size");
  expect(before[0]).toBeCloseTo(6, 6);
  expect(before[1]).toBeCloseTo(11, 6);
  expect(before[2]).toBeCloseTo(6, 6);
  engine.draw(post, 1);
  expect(engine.bodySize(post)).toEqual(before);
});

test("measures the volume enclosed by a cylinder, not its bounding box", () => {
  const post = engine.extrude("s_post", circle(4, -7, 3, 2), 11);
  engine.draw(post, 1);
  expect(engine.volume(post)).toBeCloseTo(99 * Math.PI, 6);
});

test("subtracts a through hole from the area of the selected flat face", () => {
  const base = box("s_base", 0);
  const tool = engine.extrude("s_hole", circle(5, 5, 2, -1), 12);
  const [drilled] = engine.combine("cut", base, tool);
  if (!drilled) throw new Error("The drilled body is missing");
  const top = partAt(drilled, "face", [5, 5, 10]);
  expect(engine.faceArea(top)).toBeCloseTo(100 - 4 * Math.PI, 6);
});

test("measures the area of a curved face within its trims", () => {
  const post = engine.extrude("s_post", circle(0, 0, 3), 5);
  const wall = partAt(post, "face", [0, 0, 2.5]);
  expect(engine.faceArea(wall)).toBeCloseTo(30 * Math.PI, 6);
});

test("measures the radius of a trimmed cylindrical wall and its circular arc", () => {
  const post = engine.extrude("s_post", circle(0, 0, 3), 5);
  const [half] = engine.combine("keep", post, box("s_half", -10, -5));
  if (!half) throw new Error("The half cylinder is missing");
  const wall = partAt(half, "face", [-6 / Math.PI, 0, 2.5]);
  const arc = partAt(half, "edge", [-6 / Math.PI, 0, 5]);
  expect(engine.radius(wall)).toBeCloseTo(3, 6);
  expect(engine.radius(arc)).toBeCloseTo(3, 6);
});

describe("smaller angle between straight edges or flat faces", () => {
  const rise = 5 * Math.sqrt(3);
  const prism = engine.extrude(
    "s_wedge",
    {
      plane: "xy",
      offset: 0,
      curves: [
        { item: "base", kind: "line", from: [0, 0], to: [10, 0] },
        { item: "slope", kind: "line", from: [10, 0], to: [5, rise] },
        { item: "left", kind: "line", from: [5, rise], to: [0, 0] },
      ],
    },
    4,
  );

  test("takes the smaller angle even when the edges run in opposite directions on X", () => {
    const base = partAt(prism, "edge", [5, 0, 4]);
    const slope = partAt(prism, "edge", [7.5, rise / 2, 4]);
    expect(engine.angle(base, slope)).toBeCloseTo(60, 6);
    expect(engine.angle(slope, base)).toBeCloseTo(60, 6);
  });

  test("finds the non-right angle between two flat faces", () => {
    const base = partAt(prism, "face", [5, 0, 2]);
    const slope = partAt(prism, "face", [7.5, rise / 2, 2]);
    expect(engine.angle(base, slope)).toBeCloseTo(60, 6);
  });

  test("reports zero for parallel edges and parallel faces with opposite outward normals", () => {
    const upperEdge = partAt(prism, "edge", [5, 0, 4]);
    const lowerEdge = partAt(prism, "edge", [5, 0, 0]);
    const upperFace = partAt(prism, "face", [5, rise / 3, 4]);
    const lowerFace = partAt(prism, "face", [5, rise / 3, 0]);
    expect(engine.angle(upperEdge, lowerEdge)).toBe(0);
    expect(engine.angle(upperFace, lowerFace)).toBe(0);
  });

  test("reports 90 degrees for perpendicular flat faces", () => {
    const cap = partAt(prism, "face", [5, rise / 3, 4]);
    const wall = partAt(prism, "face", [5, 0, 2]);
    expect(engine.angle(cap, wall)).toBeCloseTo(90, 6);
  });
});

test("does not guess an area, radius or angle for an unsupported selection", () => {
  const post = engine.extrude("s_post", circle(0, 0, 3), 5);
  const rim = partAt(post, "edge", [0, 0, 5]);
  const wall = partAt(post, "face", [0, 0, 2.5]);
  const cap = partAt(post, "face", [0, 0, 5]);
  const block = box("s_block", 0);
  const edge = partAt(block, "edge", [5, 0, 10]);
  const corner = partAt(block, "corner", [0, 0, 10]);
  expect(engine.faceArea(rim)).toBeUndefined();
  expect(engine.radius(cap)).toBeUndefined();
  expect(engine.radius(edge)).toBeUndefined();
  expect(engine.radius(corner)).toBeUndefined();
  expect(engine.angle(edge, cap)).toBeUndefined();
  expect(engine.angle(edge, rim)).toBeUndefined();
  expect(engine.angle(cap, wall)).toBeUndefined();
  expect(engine.angle(corner, corner)).toBeUndefined();
});

test("ignores stale bodies and invalid indices without affecting later measurements", () => {
  const post = engine.extrude("s_post", circle(0, 0, 3), 5);
  const cap = partAt(post, "face", [0, 0, 5]);
  const rim = partAt(post, "edge", [0, 0, 5]);
  for (const index of [-1, 0.5, Number.POSITIVE_INFINITY, 100]) {
    expect(engine.faceArea({ ...cap, index })).toBeUndefined();
    expect(engine.radius({ ...rim, index })).toBeUndefined();
    expect(engine.angle(cap, { ...cap, index })).toBeUndefined();
  }
  const unowned = { handle: post.handle };
  expect(engine.bodySize(unowned)).toBeUndefined();
  expect(engine.faceArea({ ...cap, body: unowned })).toBeUndefined();
  expect(engine.faceArea(cap)).toBeCloseTo(9 * Math.PI, 6);
  expect(engine.radius(rim)).toBeCloseTo(3, 6);
  engine.release(post);
  expect(engine.bodySize(post)).toBeUndefined();
  expect(engine.radius(rim)).toBeUndefined();
  expect(engine.angle(cap, cap)).toBeUndefined();
});

test("refuses a nonfinite scalar or any invalid component of a size", () => {
  expect(measured(() => Number.NaN)).toBeUndefined();
  expect(measured(() => [1, Number.POSITIVE_INFINITY, 3])).toBeUndefined();
  expect(measured(() => [1, 2, -3])).toBeUndefined();
});

test("an impossible measurement returns no result, not a failed engine", () => {
  const result = measured(() => {
    throw new EngineFailure("impossible");
  });
  expect(result).toBeUndefined();
});

test("an out-of-memory measurement still fails the engine", () => {
  expect(() =>
    measured(() => {
      throw new EngineFailure("memory");
    }),
  ).toThrow(EngineFailure);
});
