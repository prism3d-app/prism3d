import { expect, test } from "bun:test";
import { TOOLPATH_LINE_BYTES } from "../format";
import { parseToolpath } from "../parse";
import { stockU1 } from "./stock-u1";

const encode = (text: string) => new TextEncoder().encode(text);
const preview = (text: string) => parseToolpath(encode(text), "server-orca-u1");

test("the server draws the stock plan's measured wall endpoints, never the purge or the lifted travels", () => {
  const result = preview(stockU1);
  if (result.status !== "toolpath") throw new Error(result.status);
  expect([...result.path.heights]).toEqual([0.25, 0.45]);
  expect(result.path.lines).toEqual([
    {
      purpose: "outer",
      points: new Float32Array([42.6, 34.6, 0.25, 33.4, 34.6, 0.25, 42.79, 34.79, 0.45, 33.21, 34.79, 0.45]),
      ends: new Uint32Array([1, 2]),
      ordinals: new Uint32Array([1, 2]),
    },
  ]);
});

test("a stock-looking file is not automatically promoted from Library input", () => {
  expect(parseToolpath(encode(stockU1))).toEqual({ status: "toolpath-unsupported" });
});

test("a plan with only travel and stationary priming has no preview, even when the machine purges", () => {
  const withoutWalls = stockU1.replace("G1 X33.4 Y34.6 E.41828", "").replace("G1 X33.21 Y34.79 E.29437", "");
  expect(preview(withoutWalls)).toEqual({ status: "toolpath-empty" });
});

test.each([
  "G91",
  "G90",
  "M82",
  "G20",
  "G54",
  "G92 X0",
  "G2 X42 Y31 I1 J0 E.2",
  "T1",
  "DEFECT_DETECTION_DETECT",
  "SET_GCODE_OFFSET Z=1",
  "SET_VELOCITY_LIMIT ACCEL=500 ACCEL_TO_DECEL=250 MINIMUM_CRUISE_RATIO=0.5 EXTRA=1",
  "EXCLUDE_OBJECT_START NAME=Box EXTRA=1",
])("refuses the whole plan when an unqualified command occurs after deposition: %s", (command) => {
  expect(preview(stockU1.replace("G1 X33.4 Y34.6 E.41828", `G1 X33.4 Y34.6 E.41828\n${command}`))).toEqual({
    status: "toolpath-unsupported",
  });
});

test.each([
  ["; EXECUTABLE_BLOCK_START", "; missing start"],
  ["PRINT_START", "; EXECUTABLE_BLOCK_START\nPRINT_START"],
  ["G21\n", ""],
  ["G21\n", "G21\n; unexpected interruption\n"],
  ["M83 ; use relative distances for extrusion", "M82"],
  ["G1 Z.25\n", "G1 Z.25\nPRINT_START\n"],
  ["G1 Z.65\nG1 Z.25\n", ""], // The purge's Z must not anchor model paths.
  ["G92 E0", "G92 X0"],
  ["TIMELAPSE_TAKE_FRAME", "G91"],
  ["DEFECT_DETECTION_DETECT", "M82"],
  ["SET_PRINT_STATS_INFO TOTAL_LAYER=15 CURRENT_LAYER=1", "SET_PRINT_STATS_INFO"],
  ["G1 X33.4 Y34.6 E.41828", "; EXECUTABLE_BLOCK_END\nG1 X33.4 Y34.6 E.41828"],
  ["; filament end gcode", "G91"],
  ["; filament end gcode", ";LAYER_CHANGE"],
  ["TIMELAPSE_STOP", "G1 X0 Y0"],
  ["TIMELAPSE_STOP", "; EXECUTABLE_BLOCK_END"],
  ["M73 P100 R0", "G1 X0 Y0"],
  ["; EXECUTABLE_BLOCK_END", "; missing end"],
  ["; CONFIG_BLOCK_END", "G1 X0 Y0"],
])("refuses missing or changed stock framing: %s", (before, after) => {
  expect(preview(stockU1.replace(before, after))).toEqual({ status: "toolpath-unsupported" });
});

test("the same binary and line limits cover omitted machine sections", () => {
  expect(preview(stockU1.replace("PRINT_START", "PRINT_START\u0000"))).toEqual({ status: "toolpath-invalid" });
  expect(preview(stockU1.replace("PRINT_START", `;${"x".repeat(TOOLPATH_LINE_BYTES)}`))).toEqual({
    status: "toolpath-large",
  });
});
