import { expect, test } from "bun:test";
import { TOOLPATH_LAYERS, TOOLPATH_SEGMENTS } from "../format";
import { toolpathAnswer } from "../result";

const heights = new Float64Array([0.2, 0.45, 0.7]);
const line = {
  purpose: "outer",
  points: new Float32Array([0, 0, 0.2, 1, 0, 0.2, 0, 0, 0.7, 2, 0, 0.7]),
  ends: new Uint32Array([1, 1, 2]),
};

test("accepts transferred arrays in place and preserves typed reading refusals", () => {
  const path = { heights, lines: [line] };
  const answer = toolpathAnswer({ status: "toolpath", path });
  expect(answer.status).toBe("toolpath");
  if (answer.status !== "toolpath") throw new Error(answer.status);
  expect(answer.path.heights).toBe(heights);
  expect(answer.path.lines[0]?.points).toBe(line.points);
  for (const status of ["toolpath-invalid", "toolpath-unsupported", "toolpath-empty", "toolpath-large"] as const) {
    expect(toolpathAnswer({ status }).status).toBe(status);
  }
  expect(toolpathAnswer({ status: "capacity" })).toEqual({ status: "toolpath-large" });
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
      Array(10).fill(line),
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
        },
      ],
    ].map((lines) => ({ status: "toolpath", path: { lines, heights } })),
  ];
  for (const value of cases) expect(toolpathAnswer(value)).toEqual({ status: "failed" });
});
