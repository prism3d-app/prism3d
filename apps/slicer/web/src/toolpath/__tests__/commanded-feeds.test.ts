import { expect, test } from "bun:test";
import { parseToolpath } from "../parse";
import { manualFilamentPath } from "./manual-filament-fixture";

const start = "G21\nG90\nM83\nG0 X10 Y20 Z0.2\n";
const parse = (text: string) => parseToolpath(new TextEncoder().encode(text));

function draw(text: string) {
  const result = parse(text);
  if (result.status !== "toolpath") throw new Error(result.status);
  return result.path;
}

test("commanded feed follows file order through purpose and filament partitioning across layers", () => {
  const { lines, commandedFeedMmPerSecond } = draw(manualFilamentPath);
  expect(commandedFeedMmPerSecond).toEqual(new Float64Array([30, 60, 60, 90, 90, 90]));
  expect(lines.map(({ purpose, filament, ordinals }) => [purpose, filament, [...ordinals]])).toEqual([
    ["outer", 0, [1, 5]],
    ["outer", 1, [2, 4]],
    ["top", 1, [3, 6]],
  ]);
});

test("G1 feed-only, retract, prime and travel moves update feed, but never add feed entries", () => {
  const { commandedFeedMmPerSecond, lines, travel } = draw(`${start}
G0 F9000
G01 F+3000 ; reestablish a G1 feed explicitly
G1 X12 E1
G1 E-1 F1800
G1 E1 F1200
G91
M83
G1 X2 E1
M106 S128
G1 Y4 F900
G01 X2 E1
`);
  expect(commandedFeedMmPerSecond).toEqual(new Float64Array([50, 20, 15]));
  expect(lines[0]?.ordinals).toEqual(new Uint32Array([1, 2, 3]));
  expect(travel).toEqual({ points: new Float32Array([14, 20, 0.2, 14, 24, 0.2]), before: new Uint32Array([3]) });
});

test.each([
  ["no feed before the first deposit", "G1 X12 E1\nG1 X14 E1 F1200"],
  ["feed in a comment", "G1 X12 E1 ; F3000"],
  ["G0 feed alone", "G0 F9000\nG1 X12 E1"],
  ["a G0 feed after a known G1 feed", "G1 X12 E1 F3000\nG0 F9000\nG1 X14 E1"],
  ["homing after a known feed", "G1 X12 E1 F3000\nG28\nG0 X12 Y20 Z0.2\nG1 X14 E1"],
  ["disabling steppers after a known feed", "G1 X12 E1 F3000\nM84\nG0 X12 Y20 Z0.2\nG1 X14 E1"],
  ["positive F too small to represent in mm/s", `G1 X12 E1 F0.${"0".repeat(323)}5`],
])("keeps the same geometry without partial feed attribution for %s", (_, moves) => {
  const fallback = draw(start + moves);
  const withoutFeed = draw(start + moves.replace(/ F[0-9.]+/g, ""));
  expect(fallback).toEqual(withoutFeed);
  expect(fallback.commandedFeedMmPerSecond).toBeNull();
});

test("a new explicit G1 feed after homing restores attribution for the next deposition", () => {
  const path = draw(`${start}G1 X12 E1 F3000\nG28\nG0 X12 Y20 Z0.2\nG1 X14 E1 F1800`);
  expect(path.commandedFeedMmPerSecond).toEqual(new Float64Array([50, 30]));
});

test.each([
  ["G1 X12 E1 F0", "toolpath-invalid"],
  ["G1 X12 E1 F-10", "toolpath-invalid"],
  ["G1 X12 E1 F3000 F900", "toolpath-invalid"],
  ["G1 X12 E1 F1e3", "toolpath-invalid"],
  ["M220 S150", "toolpath-unsupported"],
  ["G93", "toolpath-unsupported"],
  ["G2 X14 Y20 I1 E1 F900", "toolpath-unsupported"],
] as const)("retains the existing refusal for %s after a known feed", (line, status) => {
  expect(parse(`${start}G1 X11 E1 F3000\n${line}`)).toEqual({ status });
});
