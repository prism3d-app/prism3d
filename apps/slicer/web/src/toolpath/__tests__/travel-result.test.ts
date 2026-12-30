import { expect, test } from "bun:test";
import { parseToolpath } from "../parse";
import { toolpathAnswer } from "../result";

const encoded = new TextEncoder().encode(`G90
M83
G0 X0 Y0 Z0.2
G1 X10 E1
G0 Y10
G1 X20 E1
G0 Z0.4
G1 X30 E1
G1 Y20
G1 X40 E1`);
const parsed = parseToolpath(encoded);
if (parsed.status !== "toolpath" || !parsed.path.travel || parsed.path.travel === "omitted")
  throw new Error("Missing fixture travel");
const { path } = parsed;
const { travel } = parsed.path;

test("a decoded travel batch can be drawn without copying the worker buffers", () => {
  const result = toolpathAnswer(parsed);
  if (result.status !== "toolpath" || !result.path.travel || result.path.travel === "omitted")
    throw new Error("Missing decoded travel");
  expect(result.path.travel.points).toBe(travel.points);
  expect(result.path.travel.before).toBe(travel.before);
});

test.each([
  ["absent packet", undefined],
  ["non-array points", { ...travel, points: [0] }],
  ["non-array anchors", { ...travel, before: [2, 4] }],
  ["oversized backing buffer", { ...travel, points: new Float32Array(18).subarray(0, 12) }],
  ["mismatched counts", { ...travel, before: new Uint32Array([2]) }],
  ["beyond final deposit", { ...travel, before: new Uint32Array([2, 5]) }],
  ["crosses a layer boundary", { ...travel, before: new Uint32Array([2, 3]) }],
  ["reversed", { ...travel, before: new Uint32Array([4, 2]) }],
  ["nonfinite position", { ...travel, points: Float32Array.from(travel.points, (axis, i) => (i === 1 ? NaN : axis)) }],
  ["nonplanar segment", { ...travel, points: Float32Array.from(travel.points, (axis, i) => (i === 5 ? 0.3 : axis)) }],
])("rejects a malformed travel packet: %s", (_, travel) => {
  expect(toolpathAnswer({ status: "toolpath", path: { ...path, travel } })).toEqual({ status: "failed" });
});
