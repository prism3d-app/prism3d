import { describe, expect, test } from "bun:test";
import { arcCurve } from "../arc";
import { bezierCurve, bezierSamples, pointOnBezier, twiceBezierArea } from "../bezier";
import type { Body, Curve, Flat } from "../engine";
import { type LineCurve, profileIssue } from "../profile";
import { engine } from "./model";

function bezier(item: string, from: Flat, first: Flat, second: Flat, to: Flat) {
  const curve = bezierCurve(item, from, first, second, to);
  if (!curve) throw new Error("Expected a usable curve");
  return curve;
}

const line = (item: string, from: Flat, to: Flat): LineCurve => ({ kind: "line", item, from, to });
// The area between this arch and its chord is exactly 60.
const arch = bezier("arch", [0, 0], [0, 10], [10, 10], [10, 0]);
const chord = line("chord", [10, 0], [0, 0]);
const namesOf = (body: Body) =>
  engine
    .topology(body)
    .faces.flatMap(({ names }) => names)
    .sort();

test("a curve is evaluated from its own control points and keeps exact ends", () => {
  expect([0, 0.5, 1].map((at) => pointOnBezier(arch, at))).toEqual([
    [0, 0],
    [5, 7.5],
    [10, 0],
  ]);
  expect(bezierSamples(arch, 4)).toHaveLength(5);
  expect(bezierSamples(arch, 4)[1]).toEqual([1.5625, 5.625]);
  expect(twiceBezierArea(arch, [0, 0])).toBeCloseTo(-120, 12);
  expect(twiceBezierArea(arch, [-40, 25])).toBeCloseTo(-120 + 10 * 25, 10);
  const straight = bezier("straight", [1, 2], [2, 4], [3, 6], [4, 8]);
  expect(twiceBezierArea(straight, [9, -3])).toBeCloseTo((1 - 9) * (8 + 3) - (2 + 3) * (4 - 9), 12);
});

test("a curve needs finite control points and two distinct ends", () => {
  expect(bezierCurve("loop", [0, 0], [5, 5], [-5, 5], [0, 0])).toBeUndefined();
  expect(bezierCurve("far", [0, 0], [Number.POSITIVE_INFINITY, 5], [1, 5], [3, 0])).toBeUndefined();
  expect(bezierCurve("nowhere", [0, 0], [1, 5], [1, Number.NaN], [3, 0])).toBeUndefined();
});

describe("a profile with curves", () => {
  test("closes with a line, another curve or an arc, in either direction", () => {
    expect(profileIssue({ curves: [arch, chord] })).toBeUndefined();
    expect(profileIssue({ curves: [chord, arch] })).toBeUndefined();
    expect(profileIssue({ curves: [arch, chord], open: true })).toBe("open");
    const under = bezier("under", [10, 0], [10, -10], [0, -10], [0, 0]);
    expect(profileIssue({ curves: [arch, under] })).toBeUndefined();
    const bowl = arcCurve("bowl", [5, 0], 5, 0, -180);
    if (!bowl) throw new Error("Expected a usable arc");
    expect(profileIssue({ curves: [arch, bowl] })).toBeUndefined();
    const reversed = bezier("back", [10, 0], [10, 10], [0, 10], [0, 0]);
    expect(profileIssue({ curves: [line("base", [0, 0], [10, 0]), reversed] })).toBeUndefined();
  });

  test("lets a sharp corner join a curve but refuses one that leaves the way it came", () => {
    const corner = [arch, line("down", [10, 0], [10, -6]), line("back", [10, -6], [0, 0])];
    expect(profileIssue({ curves: corner })).toBeUndefined();
    const spike = bezier("spike", [10, 0], [10, 6], [4, 3], [0, 0]);
    expect(profileIssue({ curves: [arch, spike] })).toBe("degenerate");
    expect(profileIssue({ curves: [arch, line("up", [10, 0], [10, 4]), line("back", [10, 4], [0, 0])] })).toBe(
      "degenerate",
    );
  });

  test("refuses a line or a curve that crosses or touches a curve away from its ends", () => {
    const through = [arch, line("out", [10, 0], [5, 10]), line("in", [5, 10], [5, -2]), line("back", [5, -2], [0, 0])];
    expect(profileIssue({ curves: through })).toBe("crossing");
    const tangent = [
      arch,
      line("out", [10, 0], [12, 7.5]),
      line("along", [12, 7.5], [5, 7.5]),
      line("away", [5, 7.5], [-2, 9]),
      line("back", [-2, 9], [0, 0]),
    ];
    expect(profileIssue({ curves: tangent })).toBe("crossing");
    const weave = bezier("weave", [10, 0], [-10, 20], [20, 20], [0, 0]);
    expect(profileIssue({ curves: [arch, weave] })).toBe("crossing");
    const sweep = arcCurve("sweep", [5, -5], Math.hypot(5, 5), 45, 90);
    if (!sweep) throw new Error("Expected a usable arc");
    const hook = bezier("hook", sweep.to, [-4, 12], [14, 12], sweep.from);
    expect(profileIssue({ curves: [sweep, hook] })).toBe("crossing");
  });

  test("refuses a curve that loops, turns back at a cusp, or runs along another", () => {
    const loop = bezier("loop", [0, 0], [15, 10], [-5, 10], [10, 0]);
    expect(profileIssue({ curves: [loop, chord] })).toBe("crossing");
    const cusp = bezier("cusp", [0, 0], [10, 10], [0, 10], [10, 0]);
    expect(profileIssue({ curves: [cusp, chord] })).toBe("crossing");
    const retraced = bezier("retraced", [0, 0], [20, 0], [-10, 0], [10, 0]);
    expect(profileIssue({ curves: [retraced, line("up", [10, 0], [5, 8]), line("back", [5, 8], [0, 0])] })).toBe(
      "crossing",
    );
    const again = bezier("again", [10, 0], [10, 10], [0, 10], [0, 0]);
    expect(profileIssue({ curves: [arch, again] })).toBe("degenerate");
    const nearly = bezier("nearly", [10, 0], [10.002, 10], [0, 10.002], [0, 0]);
    expect(profileIssue({ curves: [arch, line("gap", [10, 0], [10.002, 0]), nearly] })).not.toBeUndefined();
  });

  test("refuses curves that enclose no area", () => {
    const flat = bezier("flat", [0, 0], [3, 0], [7, 0], [10, 0]);
    expect(profileIssue({ curves: [flat, chord] })).not.toBeUndefined();
    expect(profileIssue({ curves: [flat] })).toBe("degenerate");
  });
});

describe("extruding a curve", () => {
  test("makes the exact solid and names the curved wall on every plane and direction", () => {
    const solids = [
      { body: engine.extrude("s_arch", { plane: "xy", offset: 0, curves: [arch, chord] }, 4), depth: 4 },
      { body: engine.extrude("s_arch", { plane: "yz", offset: 3, curves: [chord, arch] }, -2.5), depth: 2.5 },
    ];
    for (const { body, depth } of solids) {
      expect(engine.volume(body)).toBeCloseTo(60 * depth, 8);
      expect(namesOf(body)).toEqual(["s_arch/end", "s_arch/side/arch", "s_arch/side/chord", "s_arch/start"]);
    }
  });

  test("joins a curve to an arc and to another curve without a seam in the volume", () => {
    const bowl = arcCurve("bowl", [5, 0], 5, 0, -180);
    if (!bowl) throw new Error("Expected a usable arc");
    const under = bezier("under", [10, 0], [10, -10], [0, -10], [0, 0]);
    const profiles: readonly (readonly [readonly Curve[], number])[] = [
      [[arch, bowl], 60 + 12.5 * Math.PI],
      [[arch, under], 120],
    ];
    for (const [curves, area] of profiles) {
      const body = engine.extrude("s_pod", { plane: "xz", offset: 0, curves }, 3);
      expect(engine.volume(body)).toBeCloseTo(3 * area, 8);
      expect(namesOf(body)).toEqual(
        ["s_pod/end", `s_pod/side/${curves[1]?.item}`, "s_pod/side/arch", "s_pod/start"].sort(),
      );
    }
  });

  test("refuses a looping curve instead of making a solid nobody drew", () => {
    const loop = bezier("loop", [0, 0], [15, 10], [-5, 10], [10, 0]);
    expect(() => engine.extrude("s_loop", { plane: "xy", offset: 0, curves: [loop, chord] }, 4)).toThrow("impossible");
  });
});
