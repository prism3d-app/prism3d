import { expect, test } from "bun:test";
import { EMPTY_DESIGN } from "../../design/design";
import { readStepInput } from "../../design/step-types";
import { planeAxes } from "../../engine/face-frame";
import { STEP_TYPES } from "../../step-types";
import { isPlaced, placedFrame, readPlacement } from "../placement";
import { readSketch, sketchInputOf } from "../sketch";

const rectangle = { shape: "rectangle", plane: "xy", x: "0 mm", y: "0 mm", width: "10 mm", height: "4 mm" } as const;
const lift = { id: "p_lift", name: "lift", kind: "length", value: "5 mm", note: "" } as const;
const design = { ...EMPTY_DESIGN, parameters: [lift] };

test("a quarter turn about a plane's own axis lands exactly on the next base plane", () => {
  const [right, up, normal] = planeAxes.xz;
  expect(placedFrame("xy", { distance: 0, angle: 90, axis: "across" })).toEqual({
    origin: [0, 0, 0],
    right,
    up,
    normal,
  });
  expect(placedFrame("xy", { distance: 0, angle: 450, axis: "up" })).toEqual({
    origin: [0, 0, 0],
    right: [0, 0, -1],
    up: [0, 1, 0],
    normal: [1, 0, 0],
  });
  expect(placedFrame("yz", { distance: -2, angle: -90, axis: "across" })).toEqual({
    origin: [0, 0, -2],
    right: [0, 1, 0],
    up: [-1, 0, 0],
    normal: [0, 0, 1],
  });
});

test("a plane moves along its turned direction and keeps right-handed unit axes", () => {
  const frame = placedFrame("xz", { distance: 8, angle: 30, axis: "up" });
  if (!frame) throw new Error("Expected a tilted frame");
  const { origin, right, up, normal } = frame;
  const dot = (a: readonly number[], b: readonly number[]) =>
    a.reduce((sum, value, at) => sum + value * (b[at] ?? 0), 0);
  expect(up).toEqual([0, 0, 1]);
  expect([dot(right, right), dot(normal, normal), dot(right, normal), dot(right, up)]).toEqual([
    expect.closeTo(1, 12),
    expect.closeTo(1, 12),
    expect.closeTo(0, 12),
    0,
  ]);
  // Right × up is the direction.
  expect([right[1] * up[2] - right[2] * up[1], right[2] * up[0] - right[0] * up[2]]).toEqual([
    expect.closeTo(normal[0], 12),
    expect.closeTo(normal[1], 12),
  ]);
  expect(normal).toEqual([expect.closeTo(0.5, 12), expect.closeTo(-Math.sqrt(3) / 2, 12), 0]);
  expect(origin).toEqual([expect.closeTo(4, 12), expect.closeTo(-4 * Math.sqrt(3), 12), 0]);
  expect(placedFrame("xy", { distance: 12, angle: 0, axis: "across" })).toEqual({
    origin: [0, 0, 12],
    right: [1, 0, 0],
    up: [0, 1, 0],
    normal: [0, 0, 1],
  });
});

test("a placement that cannot be worked out is no frame, and a whole turn in place is no placement", () => {
  expect(placedFrame("xy", { distance: Number.POSITIVE_INFINITY, angle: 0, axis: "up" })).toBeUndefined();
  expect(placedFrame("xy", { distance: 1, angle: Number.NaN, axis: "up" })).toBeUndefined();
  expect(isPlaced({ distance: 0, angle: 720, axis: "across" })).toBe(false);
  expect(isPlaced({ distance: 0, angle: 0.5, axis: "across" })).toBe(true);
  expect(isPlaced({ distance: -1, angle: 0, axis: "up" })).toBe(true);
});

test("the distance and angle are formulas of their own kinds", () => {
  const placement = { distance: "lift * 2", angle: "30 deg + 60 deg", axis: "across" } as const;
  expect(readPlacement(placement, design)).toEqual({ distance: 10, angle: 90, axis: "across" });
  expect(readPlacement({ ...placement, distance: "30 deg" }, design)).toBeUndefined();
  expect(readPlacement({ ...placement, angle: "lift" }, design)).toBeUndefined();
  expect(readPlacement(placement, { ...design, parameters: [{ ...lift, value: "lift" }] })).toBeUndefined();
  expect(readSketch({ ...rectangle, placement }, design)).toMatchObject({
    shape: "rectangle",
    width: 10,
    frame: { origin: [0, -10, 0], up: [0, 0, 1], normal: [0, -1, 0] },
  });
  expect(readSketch({ ...rectangle, placement: { ...placement, distance: "missing" } }, design)).toBeUndefined();
  expect(readSketch(rectangle, design)).not.toHaveProperty("frame");
});

test("only version 10 and later place a base plane, and never one that is also a face", () => {
  const placement = { distance: "2 mm", angle: "15 deg", axis: "up" } as const;
  const [v9, v10] = [9, 10].map((version) => STEP_TYPES.find({ type: "sketch", version }));
  if (!v9 || !v10) throw new Error("Expected registered sketch versions");
  expect(STEP_TYPES.latest("sketch")?.version).toBe(10);
  expect(readStepInput(v9, { ...rectangle, placement })).toEqual({ ok: false, field: "input.placement" });
  expect(readStepInput(v10, { ...rectangle, placement })).toEqual({ ok: true, value: { ...rectangle, placement } });
  expect(readStepInput(v10, rectangle)).toEqual({ ok: true, value: rectangle });
  const face = { kind: "face", face: "s_plate/end" };
  expect(readStepInput(v10, { ...rectangle, face, placement })).toEqual({ ok: false, field: "input.placement" });
  expect(readStepInput(v10, { ...rectangle, placement: { ...placement, axis: "normal" } })).toEqual({
    ok: false,
    field: "input.placement.axis",
  });
  expect(readStepInput(v10, { ...rectangle, placement: { distance: "2 mm", axis: "up" } })).toEqual({
    ok: false,
    field: "input.placement.angle",
  });
  const step = {
    id: "s_tilted",
    type: "sketch",
    version: 10,
    name: "Tilted",
    enabled: true,
    madeBy: "person",
  } as const;
  expect(sketchInputOf({ ...step, input: { ...rectangle, placement } })).toEqual({ ...rectangle, placement });
});
