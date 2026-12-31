import { expect, test } from "bun:test";
import { TOOLPATH_BYTES, TOOLPATH_LAYERS, TOOLPATH_LINE_BYTES, TOOLPATH_LINES } from "../format";
import { parseToolpath } from "../parse";

const encode = (text: string) => new TextEncoder().encode(text);
const relative = "G21\nG90\nM83\nG0 X10 Y20 Z0.2\n";
const absolute = "G90\nM82\nG92 E0\nG0 X10 Y20 Z0.2\n";

test("plots actual ordered endpoints by layer and purpose, excluding travel and retraction", () => {
  const text = `${absolute}
; TYPE:External perimeter
G01 X30 E1
G1 E0.5
G0 Z0.6
G0 Y24
G1 E1
G0 Z0.2
G1 X35 E1.5
; TYPE:Inner wall
G1 Y30 E2
G92 E0
G0 Z0.45
; FEATURE: Top surface
G1 X14 E1 ; lead-in
; TYPE: Unrecognized
G1 Y22 E2
M84`;
  const result = parseToolpath(encode(`\uFEFF${text.replaceAll("\n", "\r\n")}`));
  if (result.status !== "toolpath") throw new Error(result.status);
  expect([...result.path.heights]).toEqual([0.2, 0.45]);
  expect(result.path.lines.map(({ purpose, ends }) => [purpose, [...ends]])).toEqual([
    ["outer", [2, 2]],
    ["inner", [1, 1]],
    ["top", [0, 1]],
    ["other", [0, 1]],
  ]);
  const points = (values: number[]) => new Float32Array(values);
  expect(result.path.lines.map((line) => line.points)).toEqual([
    points([10, 20, 0.2, 30, 20, 0.2, 30, 24, 0.2, 35, 24, 0.2]),
    points([35, 24, 0.2, 35, 30, 0.2]),
    points([35, 30, 0.45, 14, 30, 0.45]),
    points([14, 30, 0.45, 14, 22, 0.45]),
  ]);
});

test("move order stays global across interleaved purposes, excluding travel between layers", () => {
  const result = parseToolpath(
    encode(`${relative}
;TYPE:Outer wall
G1 X30 E1
;TYPE:Top surface
G1 Y30 E1
;TYPE:Outer wall
G1 X20 E1
G0 Z0.4
G0 X10 Y20
;TYPE:Top surface
G1 X25 E1
;TYPE:Outer wall
G1 Y25 E1`),
  );
  if (result.status !== "toolpath") throw new Error(result.status);
  expect(result.path.lines).toEqual([
    {
      purpose: "outer",
      points: new Float32Array([10, 20, 0.2, 30, 20, 0.2, 30, 30, 0.2, 20, 30, 0.2, 25, 20, 0.4, 25, 25, 0.4]),
      ends: new Uint32Array([2, 3]),
      ordinals: new Uint32Array([1, 3, 5]),
    },
    {
      purpose: "top",
      points: new Float32Array([30, 20, 0.2, 30, 30, 0.2, 10, 20, 0.4, 25, 20, 0.4]),
      ends: new Uint32Array([1, 2]),
      ordinals: new Uint32Array([2, 4]),
    },
  ]);
});

test("restates extrusion mode after switching axes, and draws only the restart after paying back E", () => {
  const text = "g28 x\nG90\nM83\nG0 X10 Y20 Z1\nG1 E-2\nG91\nM83\nG1 X12 E3\nG1 Z0.24\nG1 Y8 E1";
  const parsed = parseToolpath(encode(text));
  if (parsed.status !== "toolpath") throw new Error(parsed.status);
  expect([...parsed.path.heights]).toEqual([1, 1.24]);
  expect(parsed.path.lines[0]?.points).toEqual(new Float32Array([18, 20, 1, 22, 20, 1, 22, 20, 1.24, 22, 28, 1.24]));
  expect(parsed.path.lines[0]?.ends).toEqual(new Uint32Array([1, 2]));
});

test("draws only explicit horizontal travel that can be placed between deposits on the same layer", () => {
  const text = `${relative}G0 X15
G1 X20 E1
G1 Y25 F2000
G0 X22
G1 X23 E1
G0 Z0.6
G0 X27
G0 Z0.2
G1 X30 E1
G0 Y23
G28 X
G0 X20 Y23 Z0.2
G1 X24 E1
G0 X28
G1 X29 E-0.1
G1 X30 E1
G0 Z0.4
G0 X21
G1 X25 E1
G0 Y28
G91
M83
G0 X2
G1 Y2 E1
G0 X1`;
  const result = parseToolpath(encode(text));
  if (result.status !== "toolpath") throw new Error(result.status);
  expect([...result.path.heights]).toEqual([0.2, 0.4]);
  expect(result.path.lines[0]?.ends).toEqual(new Uint32Array([5, 7]));
  expect(result.path.travel).toEqual({
    points: new Float32Array([
      20, 20, 0.2, 20, 25, 0.2, 20, 25, 0.2, 22, 25, 0.2, 25, 23, 0.4, 25, 28, 0.4, 25, 28, 0.4, 27, 28, 0.4,
    ]),
    before: new Uint32Array([2, 2, 7, 7]),
  });
});

test("a file with only travel does not acquire a layer or a preview", () => {
  expect(parseToolpath(encode(`${relative}G0 X15\nG1 Y25\nG1 X20\n`))).toEqual({ status: "toolpath-empty" });
});

test.each([
  ["G1 X15 E1\n", "omitted", [1, 2, 3]],
  ["", "complete", [1, 2]],
  ["G0 Z0.4\nG1 X15 E1\n", "complete", [1, 2, 3]],
] as const)("only a confirmed over-budget travel run omits travel: %j", (ending, expected, ordinals) => {
  const many = `${relative}G1 X11 E1\nG0 Y21\nG1 X14 E1\n${"G0 X12\nG0 X13\n".repeat(12_501)}`;
  const result = parseToolpath(encode(many + ending));
  if (result.status !== "toolpath") throw new Error(result.status);
  expect(result.path.travel).toEqual(
    expected === "omitted"
      ? "omitted"
      : { points: new Float32Array([11, 20, 0.2, 11, 21, 0.2]), before: new Uint32Array([2]) },
  );
  expect(result.path.lines[0]?.ordinals).toEqual(new Uint32Array(ordinals));
});

test("ancillary commands have no rendering effects and positive E without displacement cannot create a layer", () => {
  const parsed = parseToolpath(encode(`${relative}M104 S200\nM106 P0 S200\nG4 P100\nM400\nG1 F1200\nG1 E1\nG1 X20\n`));
  expect(parsed).toEqual({ status: "toolpath-empty" });
});

test("files do not inherit an assumed coordinate mode or draw through unknown post-home positions", () => {
  expect(parseToolpath(encode("M83\nG0 X0 Y0 Z1\nG1 X8 E1"))).toEqual({ status: "toolpath-unsupported" });
  expect(parseToolpath(encode(`${relative}G28 Z\nG0 Z1\nG1 X8 E1`))).toEqual({ status: "toolpath-unsupported" });
  expect(parseToolpath(encode(`${relative}G1 X8 E1 F0`))).toEqual({ status: "toolpath-invalid" });
});

test.each([
  "G2 X20 Y5 I2 E1",
  "G3 X20 Y5 J1 E2",
  "G20",
  "G29",
  "G54",
  "G10",
  "G92 X0",
  "G91\nG1 X1 E1",
  "M82\nG1 X23 E3",
  "T1",
  "G28 Y\nG1 X25 E1",
  "M84 X\nG1 X25 E1",
  "G1 X20 Z0.4 E1",
  "G1 X22 E1\nG0 Z0.1\nG1 X25 E1",
  "G0 X21 E1",
  "M104 S213 G1",
  "M83 P1",
  "G90 Q1",
  "G1X20E1",
  "START_PRINT",
  "N10 G1 X23 E5*71",
  "G1 X10 A3 E2",
  "G1 X23 E1\nG3",
  "G0 X0\nG1 X3 E1\nG28 Q3",
])("refuses unknown motion or ambiguous state: %s", (code) => {
  expect(parseToolpath(encode(`${relative}${code}`))).toEqual({ status: "toolpath-unsupported" });
});

test.each([
  "G1 Q£",
  "G1 Xnan",
  "G1 X1e300",
  "G1 X",
  "G1 X1 X2",
  "G1 X10001",
  "G1 E1.1.3",
  "G92 E10000001",
  "G1 E10000001",
  "G1 E-10000000\nG1 E-1",
  "G91\nG1 X9991",
  ";binary\u0000",
  "G1 Y0\u007f",
  "G91\nG28 Z1\nG1 Y\x00",
])("refuses malformed or out-of-range numeric input: %s", (code) => {
  expect(parseToolpath(encode(`${relative}${code}`))).toEqual({ status: "toolpath-invalid" });
});

test("the reader doesn't accept binary bytes after a valid drawing", () => {
  const bytes = new Uint8Array([...encode(`${relative}G1 X11 E1\n;`), 255, 10]);
  expect(parseToolpath(bytes)).toEqual({ status: "toolpath-invalid" });
});

test("applies separate byte and line budgets and never returns truncated paths", () => {
  expect(parseToolpath(new Uint8Array(TOOLPATH_BYTES + 1))).toEqual({ status: "toolpath-large" });
  expect(parseToolpath(encode(`;${".".repeat(TOOLPATH_LINE_BYTES)}\n`))).toEqual({ status: "toolpath-large" });
  expect(parseToolpath(encode("\n".repeat(TOOLPATH_LINES + 1)))).toEqual({ status: "toolpath-large" });
  const planes = Array.from({ length: TOOLPATH_LAYERS }, (_, i) => `G0 Z${i + 1}\nG1 X${10 + (i % 2)} E1\n`).join("");
  expect(parseToolpath(encode(`${relative}G1 X11 E1\n${planes}`))).toEqual({ status: "toolpath-large" });
});

test("a path at the deposition ceiling with a different feed on every move uses just five batches", () => {
  const moves = Array.from({ length: 250_000 }, (_, i) => `G1 X${11 - (i % 2)} E1 F${60 + i}\n`).join("");
  const gcode = relative + moves;
  const result = parseToolpath(encode(gcode));
  if (result.status !== "toolpath") throw new Error(result.status);
  expect(result.path.lines.map(({ speedSlot, points }) => [speedSlot, points.byteLength])).toEqual([
    [0, 1_200_000],
    [1, 1_200_000],
    [2, 1_200_000],
    [3, 1_200_000],
    [4, 1_200_000],
  ]);
  expect(result.path.speedBands?.[0]?.low).toBe(1);
  expect(result.path.speedBands?.at(-1)?.high).toBe(250_059 / 60);
  expect(parseToolpath(encode(`${gcode}G1 X11 E1\n`))).toEqual({ status: "toolpath-large" });
});
