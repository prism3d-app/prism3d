import { expect, test } from "bun:test";
import { draftFields, isDraftValues } from "../draft-fields";
import { decode } from "../intent";

test("an unselected plate starts empty and can explicitly request zero, false and a fixed width", () => {
  expect(isDraftValues({})).toBe(true);
  expect(isDraftValues({ walls: 0, density: 0, support: false, width: 0.42 })).toBe(true);
  expect(isDraftValues({ height: 0.2, firstHeight: 0.25, top: 4, bottom: 3, pattern: "Grid" })).toBe(true);
  expect(isDraftValues({ support: true, style: "Tree slim", travel: 140, innerSpeed: 80, outerSpeed: 60 })).toBe(true);
  expect(isDraftValues({ seam: "Aligned", overlap: 15, brim: "Outer" })).toBe(true);
  expect(draftFields.filter(({ rule }) => rule.default !== undefined)).toEqual([]);
});

test("only bounded process intent survives decoding, never an engine key or a preset", () => {
  for (const value of [
    null,
    [],
    new Map(),
    { __proto__: { walls: 2 } },
    { constructor: 1 },
    { selection: "test" },
    { walls: "2" },
    { walls: 1.5 },
    { walls: -1 },
    { top: Number.NaN },
    { height: Number.POSITIVE_INFINITY },
    { height: 0 },
    { width: "100%" },
    { density: 101 },
    { seam: "unknown" },
    { support: 1 },
  ]) {
    expect(isDraftValues(value)).toBe(false);
  }
});

test("draft fields identify the requested quantity independently of engine vocabulary", () => {
  const width = draftFields.find(({ rule }) => rule.key === "width");
  const density = draftFields.find(({ rule }) => rule.key === "density");
  if (!width || !density) throw new Error("Missing draft quantities");
  expect(width.binding).toMatchObject({ meaning: "line-width", role: "outer-wall" });
  expect(decode(width, 0.42)).toEqual({ mode: "explicit", value: 0.42, unit: "mm" });
  expect(decode(density, 20)).toEqual({ mode: "explicit", value: 20, unit: "percent" });
});
