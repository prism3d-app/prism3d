import { expect, test } from "bun:test";
import { TOOLPATH_LINE_BYTES, TOOLPATH_SEGMENTS } from "../format";
import { parseToolpath } from "../parse";
import { toolpathAnswer } from "../result";
import { manualFilamentPath } from "./manual-filament-fixture";

const encode = (text: string) => new TextEncoder().encode(text);
const parse = (text: string) => parseToolpath(encode(text));
const plain = manualFilamentPath.replace(/^; MANUAL_TOOL_CHANGE.*\n/gm, "");

test("Orca's manual comments attribute exact moves without changing their layer or file order", () => {
  const result = toolpathAnswer(parse(manualFilamentPath));
  const previous = parse(plain);
  if (result.status !== "toolpath" || previous.status !== "toolpath") throw new Error("Expected a toolpath");
  expect(result.path.heights).toEqual(previous.path.heights);
  expect(result.path.travel).toEqual(previous.path.travel);
  expect(result.path.lines).toEqual([
    {
      purpose: "outer",
      filament: 0,
      points: new Float32Array([10, 10, 0.2, 52, 10, 0.2, 12, 40, 0.4, 48, 40, 0.4]),
      ends: new Uint32Array([1, 2]),
      ordinals: new Uint32Array([1, 5]),
    },
    {
      purpose: "outer",
      filament: 1,
      points: new Float32Array([10, 30, 0.2, 52, 30, 0.2, 12, 16, 0.4, 48, 16, 0.4]),
      ends: new Uint32Array([1, 2]),
      ordinals: new Uint32Array([2, 4]),
    },
    {
      purpose: "top",
      filament: 1,
      points: new Float32Array([52, 30, 0.2, 52, 38, 0.2, 48, 40, 0.4, 48, 51, 0.4]),
      ends: new Uint32Array([1, 2]),
      ordinals: new Uint32Array([3, 6]),
    },
  ]);
});

test.each([
  ["unknown producer", manualFilamentPath.replace("OrcaSlicer 2.5.5", "OrcaSlicer 2.5.4")],
  ["missing setting", manualFilamentPath.replace("; manual_filament_change = 1", "")],
  ["disabled", manualFilamentPath.replace(" = 1", " = 0")],
  ["outside config", manualFilamentPath.replace("; CONFIG_BLOCK_START\n", "")],
  ["missing end", manualFilamentPath.replace("; CONFIG_BLOCK_END", "")],
  ["duplicate config", `${manualFilamentPath}; CONFIG_BLOCK_START\n; CONFIG_BLOCK_END\n`],
  ["repeated setting", manualFilamentPath.replace(" = 1", " = 1\n; manual_filament_change = 1")],
  ["unlabelled start", manualFilamentPath.replace("; MANUAL_TOOL_CHANGE T0", "")],
  ["partial marker", manualFilamentPath.replace("T1 ; change extruder", "T")],
  ["missing delimiter", manualFilamentPath.replace("; MANUAL_TOOL_CHANGE T1", ";MANUAL_TOOL_CHANGE T1")],
  ["out-of-range ID", manualFilamentPath.replace("T1 ; change extruder", "T2")],
  ["one filament", manualFilamentPath.replaceAll("T1", "T0")],
  ["conflicting color change", `${manualFilamentPath};COLOR_CHANGE,T0,#123456`],
  ["marker inside config", manualFilamentPath.replace(" = 1", " = 1\n; MANUAL_TOOL_CHANGE T1")],
])("%s keeps the original line-type drawing", (_, text) => {
  expect(parse(text)).toEqual(parse(plain));
});

test.each(["T1", "M600", "PAUSE"])("manual comments don't permit executable %s", (command) => {
  expect(parse(manualFilamentPath.replace("T1 ; change extruder", `T1\n${command}`))).toEqual({
    status: "toolpath-unsupported",
  });
});

test("metadata and attributed paths still obey the line and deposited segment budgets", () => {
  expect(parse(manualFilamentPath.replace("T1 ; change extruder", `T${"1".repeat(TOOLPATH_LINE_BYTES)}`))).toEqual({
    status: "toolpath-large",
  });
  expect(parse(`${manualFilamentPath}${"G1 X47 E1\nG1 X48 E1\n".repeat(TOOLPATH_SEGMENTS / 2)}`)).toEqual({
    status: "toolpath-large",
  });
});
