import { expect, test } from "bun:test";
import { EMPTY_DESIGN } from "../../design/design";
import { readStepInput } from "../../design/step-types";
import { profileIssue } from "../../engine/profile";
import { STEP_TYPES } from "../../step-types";
import { type PolygonAt, polygonShape } from "../polygon";
import { readSketch, sketchInputOf } from "../sketch";

const square: PolygonAt<number> = { shape: "polygon", plane: "xy", x: 2, y: -3, sides: 4, radius: 6, angle: -90 };
const formulas: PolygonAt<string> = {
  shape: "polygon",
  plane: "yz",
  x: "1 cm",
  y: "2 mm - 5 mm",
  sides: "teeth / 2",
  radius: "2 * 3 mm",
  angle: "-60 deg / 2",
};
const design = {
  ...EMPTY_DESIGN,
  parameters: [{ id: "p_teeth", name: "teeth", kind: "number", value: "12", note: "" }],
} as const;

test("a polygon starts at its signed polar angle and uses ordinal lines with exact shared corners", () => {
  const polygon = polygonShape(square);
  if (!polygon) throw new Error("Expected a valid square");
  expect(polygon.curves).toEqual([
    { kind: "line", item: "side_1", from: [2, -9], to: [8, -3] },
    { kind: "line", item: "side_2", from: [8, -3], to: [2, 3] },
    { kind: "line", item: "side_3", from: [2, 3], to: [-4, -3] },
    { kind: "line", item: "side_4", from: [-4, -3], to: [2, -9] },
  ]);
  expect(profileIssue(polygon)).toBeUndefined();
});

test.each([3, 64])("a %i-sided polygon keeps its full turn even at a large finite angle", (sides) => {
  const angle = 2 ** 60;
  const polygon = polygonShape({ ...square, sides, angle });
  expect(polygon?.curves).toHaveLength(sides);
  expect(polygon?.curves).toEqual(polygonShape({ ...square, sides, angle: angle % 360 })?.curves);
  expect(polygon?.curves.at(-1)).toMatchObject({ item: `side_${sides}`, to: polygon?.curves[0]?.from });
});

test("a resolved sketch retains the polygon centre, signed angle, radius and face while evaluating its side count", () => {
  const face = { kind: "face", face: "s_base/end" } as const;
  const polygon = readSketch({ ...formulas, face }, design);
  expect(polygon).toMatchObject({ shape: "polygon", plane: "yz", x: 10, y: -3, sides: 6, radius: 6, angle: -30, face });
  if (polygon?.shape !== "polygon") throw new Error("Expected a resolved polygon");
  expect(polygon.curves).toHaveLength(6);
  expect(polygon.curves[0]?.from).toEqual([expect.closeTo(10 + 3 * Math.sqrt(3), 12), expect.closeTo(-6, 12)]);
});

test.each([
  ["a fractional side count", { sides: 3.5 }],
  ["too few sides", { sides: 2 }],
  ["too many sides", { sides: 65 }],
  ["non-finite sides", { sides: Infinity }],
  ["zero radius", { radius: 0 }],
  ["negative radius", { radius: -1 }],
  ["non-finite radius", { radius: Infinity }],
  ["non-finite angle", { angle: Infinity }],
  ["non-finite centre", { x: NaN }],
  ["unrepresentable corners at a large centre", { x: 2 ** 54, radius: 5 }],
  ["an overflowing area", { radius: 1e200 }],
  ["sub-tolerance sides", { radius: 1e-8 }],
] as const)("a polygon with %s has no profile", (_reason, change) => {
  expect(polygonShape({ ...square, ...change })).toBeUndefined();
});

test.each([
  ["an unknown parameter", { sides: "missing" }],
  ["a side count in length units", { sides: "4 mm" }],
  ["a non-finite result", { angle: "1 deg / 0" }],
] as const)("a polygon with %s cannot be resolved", (_reason, change) => {
  expect(readSketch({ ...formulas, ...change }, design)).toBeUndefined();
});

const origin = { plane: "xy", x: " 2 mm - 1 mm ", y: "3 mm" } as const;
const centre = { x: 1, y: 3 };
const rectangle = { ...origin, width: "2 * 3 mm", height: "4 mm" };
const circle = { ...origin, shape: "circle", diameter: "2 * 3 mm" };
const line = { id: "lead", length: "2 * 3 mm", angle: "180 deg / 2" };
const arc = { kind: "arc", id: "rim", radius: "2 * 3 mm", start: "0 deg", sweep: "180 deg / 2" };
const slots = { ...origin, shape: "slot", spacing: "2 * 3 mm", width: "4 mm", angle: "-180 deg / 2" };

test.each([
  [1, rectangle, { shape: "rectangle", width: 6, height: 4 }],
  [2, { ...rectangle, shape: "rectangle" }, { shape: "rectangle", width: 6, height: 4 }],
  [3, circle, { shape: "circle", diameter: 6 }],
  [4, { ...origin, shape: "line", segments: [line] }, { shape: "line", curves: [{ item: "lead", to: [1, 9] }] }],
  [5, { ...origin, shape: "path", segments: [arc] }, { shape: "path", curves: [{ item: "rim", radius: 6 }] }],
  [6, slots, { shape: "slot", spacing: 6, angle: -90 }],
  [7, { ...rectangle, shape: "rectangle" }, { shape: "rectangle", width: 6, height: 4 }],
] as const)("sketch v%i replays its original formulas but not polygons", (version, input, geometry) => {
  const type = "sketch";
  const schema = STEP_TYPES.find({ type, version });
  if (!schema) throw new Error("Expected a registered sketch schema");
  expect(readStepInput(schema, { ...origin, shape: "polygon" })).toEqual({ ok: false, field: "input.shape" });
  const saved = sketchInputOf({ type, version, input, id: "s_saved", name: "Saved", madeBy: "person", enabled: true });
  if (!saved) throw new Error("Expected the original sketch input");
  expect(saved).toMatchObject(input);
  expect(readSketch(saved, design)).toMatchObject({ ...centre, ...geometry });
});

test("sketch v8 accepts the polygon formulas without evaluating or rewriting them", () => {
  const latest = STEP_TYPES.latest("sketch");
  if (!latest) throw new Error("Expected a registered sketch schema");
  expect(latest.version).toBe(8);
  expect(readStepInput(latest, formulas)).toEqual({ ok: true, value: formulas });
});

test.each([
  [{ ...formulas, sides: undefined }, "input.sides"],
  [{ ...formulas, radius: undefined }, "input.radius"],
  [{ ...formulas, angle: undefined }, "input.angle"],
  [{ ...formulas, width: "2 mm" }, "input.width"],
  [{ ...formulas, spacing: "2 mm" }, "input.spacing"],
  [{ ...formulas, close: "close" }, "input.close"],
  [{ ...formulas, rounds: [] }, "input.rounds"],
  [{ shape: "circle", plane: "xy", x: "0 mm", y: "0 mm", diameter: "5 mm", sides: "4" }, "input.sides"],
  [{ shape: "circle", plane: "xy", x: "0 mm", y: "0 mm", diameter: "5 mm", radius: "3 mm" }, "input.radius"],
] as const)("v8 refuses fields missing from or foreign to the chosen shape %#", (input, field) => {
  const schema = STEP_TYPES.find({ type: "sketch", version: 8 });
  if (!schema) throw new Error("Expected the polygon sketch schema");
  expect(readStepInput(schema, input)).toEqual({ ok: false, field });
});
