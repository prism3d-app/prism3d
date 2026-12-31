import { expect, test } from "bun:test";
import { TOOLPATH_LAYERS, TOOLPATH_SEGMENTS } from "../format";
import { toolpathAnswer } from "../result";

const heights = new Float64Array([0.2, 0.45, 0.7]);
const line = {
  purpose: "outer",
  points: new Float32Array([0, 0, 0.2, 1, 0, 0.2, 0, 0, 0.7, 2, 0, 0.7]),
  ends: new Uint32Array([1, 1, 2]),
  ordinals: new Uint32Array([1, 3]),
};
const top = {
  purpose: "top",
  points: new Float32Array([0, 0, 0.45, 1, 0, 0.45]),
  ends: new Uint32Array([0, 1, 1]),
  ordinals: new Uint32Array([2]),
};

test("accepts transferred arrays in place and preserves typed reading refusals", () => {
  const path = { heights, lines: [line, top], travel: null };
  const answer = toolpathAnswer({ status: "toolpath", path });
  expect(answer.status).toBe("toolpath");
  if (answer.status !== "toolpath") throw new Error(answer.status);
  expect(answer.path.heights).toBe(heights);
  expect(answer.path.lines[0]?.points).toBe(line.points);
  expect(answer.path.lines[0]?.ordinals).toBe(line.ordinals);
  for (const status of ["toolpath-invalid", "toolpath-unsupported", "toolpath-empty", "toolpath-large"] as const) {
    expect(toolpathAnswer({ status }).status).toBe(status);
  }
  expect(toolpathAnswer({ status: "capacity" })).toEqual({ status: "toolpath-large" });
});

test.each([
  [
    "missing second filament",
    [
      { ...line, filament: 0 },
      { ...top, filament: 0 },
    ],
  ],
  ["partial attribution", [{ ...line, filament: 0 }, top]],
  [
    "out of range",
    [
      { ...line, filament: 2 },
      { ...top, filament: 0 },
    ],
  ],
  [
    "duplicate purpose and filament",
    [
      { ...line, filament: 0 },
      { ...line, filament: 0 },
      { ...top, filament: 1 },
    ],
  ],
])("refuses %s in a worker packet", (_, lines) => {
  expect(toolpathAnswer({ status: "toolpath", path: { heights, lines, travel: null } })).toEqual({ status: "failed" });
});

test.each([
  ["untyped", [1, 3]],
  ["absent", undefined],
  ["wrong length", new Uint32Array([1])],
  ["larger backing buffer", new Uint32Array([1, 3, 0]).subarray(0, 2)],
  ["outside the layer", new Uint32Array([2, 3])],
  ["outside the file", new Uint32Array([1, 4])],
])("refuses %s move order in a worker result", (_, ordinals) => {
  const lines = [{ ...line, ordinals }, top];
  expect(toolpathAnswer({ status: "toolpath", path: { heights, lines, travel: null } })).toEqual({ status: "failed" });
});

test.each([
  ["two batches use the same move number", new Uint32Array([1, 2]), new Uint32Array([1])],
  ["one batch runs backward", new Uint32Array([2, 1]), new Uint32Array([3])],
])("refuses a single layer where %s", (_, outerMoves, topMoves) => {
  const lines = [
    { ...line, ends: new Uint32Array([2]), ordinals: outerMoves },
    { ...top, ends: new Uint32Array([1]), ordinals: topMoves },
  ];
  expect(
    toolpathAnswer({ status: "toolpath", path: { heights: new Float64Array([0.2]), lines, travel: null } }),
  ).toEqual({
    status: "failed",
  });
});

test("refuses a declared layer with no deposited moves", () => {
  expect(
    toolpathAnswer({
      status: "toolpath",
      path: { heights, lines: [{ ...line, ordinals: new Uint32Array([1, 2]) }], travel: null },
    }),
  ).toEqual({ status: "failed" });
});

test("rejects bad transferred response shapes instead of mounting an unbounded scene", () => {
  const cases = [
    null,
    { status: "unexpected" },
    { status: "toolpath", path: false },
    ...[
      [],
      new Float64Array(0),
      new Float64Array(TOOLPATH_LAYERS + 1),
      new Float64Array([0.5, 0.4]),
      new Float64Array([NaN]),
    ].map((heights) => ({ status: "toolpath", path: { lines: [line], heights } })),
    ...[
      false,
      [],
      [line, line],
      Array(17).fill(line),
      [{ ...line, purpose: "arbitrary" }],
      [{ ...line, ends: [1, 1, 2] }],
      [{ ...line, ends: new Uint32Array([1, 2]) }],
      [{ ...line, ends: new Uint32Array([2, 1, 2]) }],
      [{ ...line, ends: new Uint32Array([1, 3, 2]) }],
      [{ ...line, points: new Float32Array(1) }],
      [{ ...line, points: new Float32Array(0) }],
      [
        {
          ...line,
          points: new Float32Array((TOOLPATH_SEGMENTS + 1) * 6),
          ends: new Uint32Array([0, 0, TOOLPATH_SEGMENTS + 1]),
          ordinals: new Uint32Array(TOOLPATH_SEGMENTS + 1),
        },
      ],
    ].map((lines) => ({ status: "toolpath", path: { lines, heights } })),
  ];
  for (const value of cases) expect(toolpathAnswer(value)).toEqual({ status: "failed" });
});
