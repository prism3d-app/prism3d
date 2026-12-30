import { expect, test } from "bun:test";
import type { FaceFrame } from "../engine";
import { frameOf, projectEdge } from "../project-edge";

const xy = frameOf({ plane: "xy" });
const raised: FaceFrame = { origin: [0, 0, 7], right: [1, 0, 0], up: [0, 1, 0], normal: [0, 0, 1] };
type At = readonly [number, number, number];
const line = (from: At, to: At) => ({ kind: "line", from, to }) as const;

test("a sketch on a base plane uses that plane's axes, and one that is placed uses its own", () => {
  expect(xy).toEqual({ origin: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0], normal: [0, 0, 1] });
  expect(frameOf({ plane: "xz" })).toEqual({ origin: [0, 0, 0], right: [1, 0, 0], up: [0, 0, 1], normal: [0, -1, 0] });
  expect(frameOf({ plane: "xy", frame: raised })).toBe(raised);
});

test("a straight edge drops to a line wherever the plane is, unless it points straight at the plane", () => {
  const sloped = line([1, 2, 3], [4, 6, -9]);
  const drawn = { kind: "line", item: "a", from: [1, 2], to: [4, 6] } as const;
  expect(projectEdge("a", sloped, xy)).toEqual(drawn);
  expect(projectEdge("a", sloped, raised)).toEqual(drawn);
  expect(projectEdge("a", sloped, frameOf({ plane: "yz" }))).toEqual({ ...drawn, from: [2, 3], to: [6, -9] });
  expect(projectEdge("a", line([1, 2, 3], [1, 2, 30]), xy)).toBeUndefined();
  expect(projectEdge("a", line([1, 2, 3], [Number.NaN, 2, 3]), xy)).toBeUndefined();
});

const circle = { kind: "circle", centre: [3, 4, 5], axis: [0, 0, 1], radius: 2 } as const;

test("a circle stays a circle only on a plane that faces along its axis, either way", () => {
  const drawn = { kind: "circle", item: "c", centre: [3, 4], radius: 2 } as const;
  expect(projectEdge("c", circle, xy)).toEqual(drawn);
  expect(projectEdge("c", { ...circle, axis: [0, 0, -2] }, raised)).toEqual(drawn);
  expect(projectEdge("c", { ...circle, axis: [0, 0.01, 1] }, xy)).toBeUndefined();
  expect(projectEdge("c", circle, frameOf({ plane: "xz" }))).toBeUndefined();
  expect(projectEdge("c", { ...circle, radius: 0 }, xy)).toBeUndefined();
  expect(projectEdge("c", { ...circle, centre: [Number.POSITIVE_INFINITY, 0, 0] }, xy)).toBeUndefined();
});

test("part of a circle goes the way round that passes its middle place", () => {
  const ends = (through: readonly [number, number, number]) =>
    ({ ...circle, ends: [[5, 4, 5], through, [3, 6, 5]] }) as const;
  const short = projectEdge("r", ends([3 + Math.SQRT2, 4 + Math.SQRT2, 5]), xy);
  expect(short).toMatchObject({
    kind: "arc",
    item: "r",
    from: [5, 4],
    to: [3, 6],
    centre: [3, 4],
    radius: 2,
    start: 0,
  });
  expect(short).toHaveProperty("sweep", expect.closeTo(Math.PI / 2, 12));
  const long = projectEdge("r", ends([1, 4, 5]), xy);
  expect(long).toHaveProperty("sweep", expect.closeTo(-1.5 * Math.PI, 12));
  // Ends that are not on the circle describe no arc.
  expect(
    projectEdge(
      "r",
      {
        ...circle,
        ends: [
          [9, 4, 5],
          [1, 4, 5],
          [3, 6, 5],
        ],
      },
      xy,
    ),
  ).toBeUndefined();
  expect(
    projectEdge(
      "r",
      {
        ...circle,
        ends: [
          [5, 4, 5],
          [1, 4, 5],
          [5, 4, 5],
        ],
      },
      xy,
    ),
  ).toBeUndefined();
});
