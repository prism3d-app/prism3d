import { buildStep } from "../build/build-step";
import { StepFailure } from "../build/failure";
import type { Design, Step } from "../design/design";
import { type Input, readInput } from "../design/fields";
import { evaluate } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import type { Plane, Profile } from "../engine/engine";
import { SAME } from "../engine/outline";
import type { LineCurve } from "../engine/profile";

export const RECTANGLE_SIDES = ["front", "right", "back", "left"] as const;
export const RECTANGLE_CONSTRAINT_VERSION = 13;

export const rectangleConstraintFields = {
  driving: { kind: "choice", from: ["width", "height", "both"], optional: true },
  anchor: { kind: "choice", from: ["origin"], optional: true },
} as const;

export type RectangleInput = {
  readonly plane: Plane;
  readonly x: string;
  readonly y: string;
  readonly width: string;
  readonly height: string;
  readonly driving?: (typeof rectangleConstraintFields.driving.from)[number];
  /** The master extent; the other extent follows it on each build. */
  readonly equalSides?: "width" | "height";
  readonly anchor?: (typeof rectangleConstraintFields.anchor.from)[number];
};

/** A formula that happens to be zero today could move the anchor on a later build. */
export function invalidAnchor({ anchor, x, y }: Input) {
  if (anchor === undefined) return undefined;
  if (x !== "0 mm") return "x";
  return y !== "0 mm" ? "y" : undefined;
}

export function misplacedRectangleConstraint(input: object) {
  if ("shape" in input && input.shape === "rectangle") return undefined;
  if ("equalSides" in input) return "equalSides";
  return Object.keys(rectangleConstraintFields).find((field) => Object.hasOwn(input, field));
}

interface Rectangle {
  readonly plane: Plane;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const LENGTH = { kind: "formula", of: "length" } as const;
const RECTANGLE_STEP = {
  type: "sketch",
  version: 1,
  fields: {
    plane: { kind: "choice", from: ["xy", "xz", "yz"] },
    x: LENGTH,
    y: LENGTH,
    width: LENGTH,
    height: LENGTH,
  },
} as const;

function rectangleFormulas({ x, y, width, height }: Step["input"]) {
  return typeof x === "string" && typeof y === "string" && typeof width === "string" && typeof height === "string"
    ? { x, y, width, height }
    : undefined;
}

/** Recognize the built-in step without changing the source formulas. */
export const rectangleInputOf = (step: Step): RectangleInput | undefined => {
  const { type, version, fields } = RECTANGLE_STEP;
  if (step.type !== type || step.version !== version) return undefined;
  const read = readInput(fields, step.input);
  if (!read.ok) return undefined;
  const plane = fields.plane.from.find((plane) => plane === read.value["plane"]);
  const formulas = rectangleFormulas(read.value);
  return plane && formulas ? { plane, ...formulas } : undefined;
};

function extentEnd(start: number, size: number) {
  const end = start + size;
  // A positive size can disappear or change when added to a sufficiently large coordinate.
  return size > 0 && end > start && Math.abs(end - start - size) <= SAME ? end : undefined;
}

export function invalidEqualSides({ equalSides, driving }: Input) {
  if (equalSides === undefined) return undefined;
  if (equalSides !== "width" && equalSides !== "height") return "equalSides";
  return driving !== undefined && driving !== equalSides ? "equalSides" : undefined;
}

export function equalExtents(width: number, height: number, master: RectangleInput["equalSides"]) {
  if (!(width > 0 && height > 0)) return undefined;
  return { width: master === "height" ? height : width, height: master === "width" ? width : height };
}

function oppositeCorner({ x, y, width, height }: Rectangle) {
  const right = extentEnd(x, width);
  const back = extentEnd(y, height);
  return right === undefined || back === undefined ? undefined : { right, back };
}

/** Work out the plane-local lengths in millimetres for a preview. */
export const readRectangle = (input: RectangleInput, design: Design): Rectangle | undefined => {
  if (invalidAnchor(input) || invalidEqualSides(input)) return undefined;
  const worked = parameterValues(design.parameters);
  if (!worked.ok) return undefined;
  const length = (source: string) => {
    const read = evaluate(source, LENGTH.of, worked.values);
    return read.ok ? read.value : undefined;
  };
  const x = length(input.x);
  const y = length(input.y);
  const width = length(input.width);
  const height = length(input.height);
  if (x === undefined || y === undefined || width === undefined || height === undefined) return undefined;
  const extents = equalExtents(width, height, input.equalSides);
  if (!extents) return undefined;
  const rectangle = { plane: input.plane, x, y, ...extents };
  return oppositeCorner(rectangle) ? rectangle : undefined;
};

export function rectangleProfile(
  rectangle: Rectangle,
): (Omit<Profile, "curves"> & { readonly curves: readonly LineCurve[] }) | undefined {
  const opposite = oppositeCorner(rectangle);
  if (!opposite) return undefined;
  const { plane, x, y } = rectangle;
  const { right, back } = opposite;
  const [frontSide, rightSide, backSide, leftSide] = RECTANGLE_SIDES;
  return {
    plane,
    offset: 0,
    curves: [
      { kind: "line", item: frontSide, from: [x, y], to: [right, y] },
      { kind: "line", item: rightSide, from: [right, y], to: [right, back] },
      { kind: "line", item: backSide, from: [right, back], to: [x, back] },
      { kind: "line", item: leftSide, from: [x, back], to: [x, y] },
    ],
  };
}

export const rectangleStep = buildStep({
  ...RECTANGLE_STEP,
  run(input) {
    const sketch = rectangleProfile(input);
    if (!sketch) throw new StepFailure({ reason: "impossible", items: [] });
    return { sketch };
  },
});
