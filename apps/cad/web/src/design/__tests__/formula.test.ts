import { describe, expect, test } from "bun:test";
import type { Parameter, QuantityKind } from "../design";
import { evaluate, type FormulaReason, renameIn } from "../formula/evaluate";
import { isParameterName, parameterValues } from "../formula/parameters";
import { plain } from "../formula/quantity";

const values = new Map([
  ["wall", { value: 2, length: 1, angle: 0 }],
  ["tilt", { value: 30, length: 0, angle: 1 }],
  ["count", plain(6)],
  ["Höhe", { value: 7, length: 1, angle: 0 }],
]);

describe("a formula gives its value in millimetres and degrees", () => {
  const cases: readonly [string, QuantityKind, number][] = [
    ["12 mm", "length", 12],
    ["1.5cm", "length", 15],
    [".5 in", "length", 12.7],
    ["wall * 2 + 0.2 mm", "length", 4.2],
    ["2 * (wall + 1 mm)", "length", 6],
    ["10 mm - 2 mm - 3 mm", "length", 5],
    ["12 mm / 2 / 3", "length", 2],
    ["-wall + 5 mm", "length", 3],
    ["--wall", "length", 2],
    ["+count", "number", 6],
    ["wall / 1 mm", "number", 2],
    ["45 deg", "angle", 45],
    ["360 deg / count", "angle", 60],
    ["sin(tilt)", "number", 0.5],
    ["cos(60 deg)", "number", 0.5],
    ["tan(45 deg)", "number", 1],
    ["sqrt(3 mm * 3 mm + 4 mm * 4 mm)", "length", 5],
    ["min(wall, 5 mm, 1 cm)", "length", 2],
    ["max(wall, 5 mm)", "length", 5],
    ["abs(2 mm - 5 mm)", "length", 3],
    ["round(2.5)", "number", 3],
    ["floor(2.9)", "number", 2],
    ["ceil(wall / 1.5 mm)", "number", 2],
    ["Höhe", "length", 7],
  ];
  test.each(cases)("%s", (text, kind, expected) => {
    const result = evaluate(text, kind, values);
    expect(result.ok ? result.value : result.problem).toBeCloseTo(expected, 10);
  });
});

describe("a formula that cannot be used says why and where", () => {
  const cases: readonly [string, QuantityKind, FormulaReason, number][] = [
    ["", "length", "syntax", 0],
    ["5 mm +", "length", "syntax", 6],
    ["(5 mm", "length", "syntax", 5],
    ["5 mm 6 mm", "length", "syntax", 5],
    ["mm", "length", "syntax", 0],
    ["max", "length", "syntax", 3],
    ["max(1", "number", "syntax", 5],
    ["1e3", "number", "syntax", 1],
    ["1,5 mm", "length", "syntax", 1],
    ["wall; alert(1)", "length", "syntax", 4],
    ["wal * 2", "length", "unknown-name", 0],
    ["constructor", "length", "unknown-name", 0],
    ["5", "length", "kind", 0],
    ["5 mm", "angle", "kind", 0],
    ["wall * wall", "length", "kind", 0],
    ["wall + 45 deg", "length", "kind", 5],
    ["wall + 1", "length", "kind", 5],
    ["sin(wall)", "number", "kind", 0],
    ["round(wall)", "length", "kind", 0],
    ["sqrt(wall)", "length", "kind", 0],
    ["max(wall, 3)", "length", "kind", 0],
    ["abs(1, 2)", "number", "kind", 0],
    ["wall / 0", "length", "not-finite", 0],
    ["sqrt(-1)", "number", "not-finite", 0],
    ["1".padEnd(501, "0"), "number", "too-long", 500],
  ];
  test.each(cases)("%s as %s", (text, kind, reason, at) => {
    expect(evaluate(text, kind, values)).toEqual({ ok: false, problem: { reason, at } });
  });
});

test("the deepest brackets a formula can hold are still worked out", () => {
  expect(evaluate(`${"(".repeat(249)}1${")".repeat(249)}`, "number", values)).toEqual({ ok: true, value: 1 });
});

test("renaming changes only that whole word and keeps the rest as typed", () => {
  expect(renameIn("wall*2  + walls - max( wall,1 mm )", "wall", "side")).toBe("side*2  + walls - max( side,1 mm )");
});

test("a parameter's name is one word that is not a unit or a function", () => {
  const names = [
    "wall",
    "wall_2",
    "_x",
    "Höhe",
    "चौड़ाई",
    "2wall",
    "wall thickness",
    "mm",
    "sqrt",
    "",
    "a".repeat(61),
    5,
  ];
  expect(names.filter(isParameterName)).toEqual(["wall", "wall_2", "_x", "Höhe", "चौड़ाई"]);
});

describe("parameters", () => {
  const parameter = (name: string, value: string, kind: QuantityKind = "length"): Parameter => ({
    id: `p_${name}`,
    name,
    kind,
    value,
    note: "",
  });

  test("are worked out whatever order they are listed in", () => {
    const result = parameterValues([
      parameter("outer", "inner + wall * 2"),
      parameter("inner", "wall * 3"),
      parameter("wall", "2 mm"),
    ]);
    expect(result.ok && result.values.get("outer")?.value).toBe(10);
  });

  test("that refer to themselves are refused, directly or through another", () => {
    const cycle = { ok: false, parameter: "p_a", problem: { reason: "cycle", at: 0 } } as const;
    expect(parameterValues([parameter("a", "a")])).toEqual(cycle);
    expect(parameterValues([parameter("a", "b"), parameter("b", "a")])).toEqual(cycle);
  });

  test("that only use a circle are not blamed for it", () => {
    const listed = [parameter("x", "y"), parameter("y", "a"), parameter("a", "b"), parameter("b", "a")];
    expect(parameterValues(listed)).toEqual({ ok: false, parameter: "p_a", problem: { reason: "cycle", at: 0 } });
  });

  test("are named when their own formula is wrong", () => {
    const wrong = { ok: false, parameter: "p_b", problem: { reason: "kind", at: 0 } } as const;
    expect(parameterValues([parameter("a", "1 mm"), parameter("b", "a", "angle")])).toEqual(wrong);
  });

  test("in the longest chain a design can hold are worked out", () => {
    const chain = Array.from({ length: 500 }, (_, at) => parameter(`n${at}`, at < 499 ? `n${at + 1} + 1 mm` : "1 mm"));
    const result = parameterValues(chain);
    expect(result.ok && result.values.get("n0")?.value).toBe(500);
  });
});
