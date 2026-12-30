import { expect, test } from "bun:test";
import { type Design, EMPTY_DESIGN, type Step } from "../../design/design";
import { readDesign, writeDesign } from "../../design/document";
import { STEP_TYPES } from "../../step-types";
import { type RectangleInput, readRectangle, rectangleInputOf, rectangleProfile } from "../rectangle";
import { readSketch, type SketchInput, sketchInputOf, writeSketchInput } from "../sketch";

const INPUT: RectangleInput = { plane: "xz", x: "-3 mm", y: "1 in", width: " Side * 2 ", height: "8 mm" };
const STEP: Step = {
  id: "s_base",
  type: "sketch",
  version: 1,
  name: "Base",
  enabled: false,
  madeBy: "person",
  input: INPUT,
};
const DESIGN: Design = {
  ...EMPTY_DESIGN,
  units: "in",
  parameters: [
    { id: "p_side", name: "Side", kind: "length", value: "wall + 2 cm", note: "" },
    { id: "p_wall", name: "wall", kind: "length", value: "2 mm", note: "" },
  ],
};

test("a disabled rectangle is still editable with its original formula text", () => {
  expect(rectangleInputOf(STEP)).toEqual(INPUT);
});

test.each([
  ["a different type", { ...STEP, type: "plugin/sketch" }],
  ["a newer version", { ...STEP, version: 2 }],
  ["a fixture sketch", { ...STEP, input: { x: "0 mm", width: "20 mm", z: "0 mm" } }],
  ["a plane outside the base planes", { ...STEP, input: { ...INPUT, plane: "face" } }],
  ["a numeric value in place of a formula", { ...STEP, input: { ...INPUT, height: 8 } }],
  ["an unknown field", { ...STEP, input: { ...INPUT, offset: "2 mm" } }],
] as const)("the rectangle editor does not recognize %s", (_label, step) => {
  expect(rectangleInputOf(step)).toBeUndefined();
});

test("rectangle formulas resolve named lengths and mixed units to millimetres", () => {
  expect(readRectangle(INPUT, DESIGN)).toEqual({ plane: "xz", x: -3, y: 25.4, width: 44, height: 8 });
});

const origin = { plane: "xz", x: "0 mm", y: "0 mm" } as const;
const rectangle = { ...INPUT, ...origin, shape: "rectangle" } as const;
const circle = { ...origin, shape: "circle", diameter: "4 mm" } as const;

test.each([{ driving: "width" }, { anchor: "origin" }] as const)(
  "a preview cannot carry rectangle constraints %j onto a circle",
  (constraint) => {
    const input = { ...circle, ...constraint };
    expect(readSketch(input, DESIGN)).toBeUndefined();
  },
);

test.each([
  rectangle,
  { ...rectangle, anchor: "origin" },
  { ...rectangle, driving: "width" },
  { ...rectangle, driving: "height" },
  { ...rectangle, driving: "both", anchor: "origin" },
] as const)("v13 preserves only the explicit constraints in %j, apart from the evaluated shape", (input) => {
  const step = { ...STEP, version: 13, input: writeSketchInput(input) };
  expect(sketchInputOf(step)).toStrictEqual(input);
  expect(readSketch(input, DESIGN)).toStrictEqual({
    shape: "rectangle",
    plane: "xz",
    x: 0,
    y: 0,
    width: 44,
    height: 8,
  });
});

test.each([
  [{ ...rectangle, driving: "neither" }, "driving"],
  [{ ...rectangle, anchor: "free" }, "anchor"],
  [{ ...circle, driving: "width" }, "driving"],
  [{ ...circle, anchor: "origin" }, "anchor"],
  [{ ...rectangle, anchor: "origin", x: "1 mm" }, "x"],
  [{ ...rectangle, anchor: "origin", y: "0 cm" }, "y"],
] as const)("a saved sketch with inconsistent constraints %j is damaged at %s", (input, field) => {
  const step = { ...STEP, version: 13, input };
  const file = writeDesign({ ...DESIGN, steps: [step] });
  expect(readDesign(file, STEP_TYPES)).toEqual({ status: "damaged", field: `steps.0.input.${field}` });
  expect(sketchInputOf(step)).toBeUndefined();
});

test.each([{ x: "Side - 22 mm" }, { y: "0 mm " }, { y: "2 mm" }])(
  "an origin anchor refuses a preview with a noncanonical source %j even if it evaluates to zero",
  (change) => {
    const input: SketchInput = { ...rectangle, ...change, anchor: "origin" };
    expect(readSketch(input, DESIGN)).toBeUndefined();
  },
);

const LARGE = `${"9".repeat(308)} mm`;

test.each([
  ["zero width", { width: "0 mm" }],
  ["negative height", { height: "-2 mm" }],
  ["an unknown parameter", { x: "missing" }],
  ["a unitless field", { y: "1" }],
  ["a nonfinite formula result", { width: "1 mm / 0" }],
  ["an overflowing end coordinate", { x: LARGE, width: LARGE }],
  ["an end coordinate rounded to the starting point", { y: "10000000000000000 mm", height: "1 mm" }],
] as const)("there is no preview with %s", (_label, change) => {
  expect(readRectangle({ ...INPUT, ...change }, DESIGN)).toBeUndefined();
});

test("there is no preview when a named parameter fails", () => {
  const parameters = DESIGN.parameters.filter(({ name }) => name !== "wall");
  expect(readRectangle(INPUT, { ...DESIGN, parameters })).toBeUndefined();
});

test.each(["xy", "xz", "yz"] as const)("a rectangle on %s is a closed outline with stable side IDs", (plane) => {
  expect(rectangleProfile({ plane, x: -2, y: 3, width: 6, height: 7 })).toEqual({
    plane,
    offset: 0,
    curves: [
      { kind: "line", item: "front", from: [-2, 3], to: [4, 3] },
      { kind: "line", item: "right", from: [4, 3], to: [4, 10] },
      { kind: "line", item: "back", from: [4, 10], to: [-2, 10] },
      { kind: "line", item: "left", from: [-2, 10], to: [-2, 3] },
    ],
  });
});
