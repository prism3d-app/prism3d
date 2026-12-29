import { expect, test } from "bun:test";
import type { Engine, Profile } from "../../engine/engine";
import { faceFrame } from "../../engine/face-frame";
import { throughDistance } from "../through";

const target = { handle: 1 };
const box: Pick<Engine, "bounds"> = {
  bounds: () => [
    [0, 0, 0],
    [10, 20, 30],
  ],
};
const plane: Profile = { plane: "xy", offset: 0, curves: [] };

test("through all projects conservative exact bounds into an oblique placed sketch's direction", () => {
  const frame = faceFrame("xy", [1, 0, 1], [5, 0, 5]);
  if (!frame) throw new Error("Missing oblique frame");
  const profile = { ...plane, frame, offset: 1 };
  // The far corner is (10, 20, 30); the profile is one millimetre ahead of the plane x + z = 10.
  expect(throughDistance(box, target, profile, false)).toBeCloseTo(30 / Math.SQRT2 - 1 + 0.0001, 8);
  expect(throughDistance(box, target, profile, true)).toBeCloseTo(10 / Math.SQRT2 + 1 + 0.0001, 8);
});

test("through all does not reverse a requested direction or accept non-finite bounds", () => {
  expect(throughDistance(box, target, { ...plane, offset: 30 }, false)).toBe("no-material");
  const invalid: Pick<Engine, "bounds"> = {
    bounds: () => [
      [0, 0, 0],
      [1, 1, Infinity],
    ],
  };
  expect(() => throughDistance(invalid, target, plane, false)).toThrow("impossible");
});

test("a prism overshoots even when a fixed millimetre allowance cannot change its far distance", () => {
  const large: Pick<Engine, "bounds"> = {
    bounds: () => [
      [0, 0, 0],
      [1, 1, 1e20],
    ],
  };
  const distance = throughDistance(large, target, plane, false);
  expect(typeof distance === "number" && distance > 1e20).toBe(true);
  const overflow: Pick<Engine, "bounds"> = {
    bounds: () => [
      [0, 0, 0],
      [1, 1, Number.MAX_VALUE],
    ],
  };
  expect(() => throughDistance(overflow, target, plane, false)).toThrow("impossible");
});
