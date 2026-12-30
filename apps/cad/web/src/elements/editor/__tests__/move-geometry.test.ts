import { expect, test } from "bun:test";
import { EMPTY_DESIGN, type Step } from "../../../design/design";
import { readSketch } from "../../../sketch/sketch";
import { freeCoordinates, moveGeometry } from "../move-geometry";

const base = { plane: "xy", x: "0 mm", y: "0 mm" } as const;
const design = {
  ...EMPTY_DESIGN,
  parameters: [{ id: "p_span", kind: "length", name: "span", value: "20 mm", note: "" }],
} as const;
const circle = { ...base, shape: "circle", diameter: "span" } as const;
const path = {
  ...base,
  shape: "path",
  segments: [
    { id: "turn", kind: "arc", radius: "span / 4", start: "0 deg", sweep: "90 deg" },
    {
      kind: "bezier",
      id: "bend",
      startHandleX: "-2 mm",
      startHandleY: "5 mm",
      endHandleX: "-5 mm",
      endHandleY: "2 mm",
      endX: "-5 mm",
      endY: "0 mm",
    },
  ],
} as const;
const line = { ...base, shape: "line", segments: [{ id: "leg", length: "span", angle: "0 deg" }] } as const;
const fixed: Step = {
  id: "s_base",
  type: "sketch",
  version: 16,
  name: "Base",
  madeBy: "person",
  enabled: true,
  input: circle,
};
const linked = { ...design, steps: [fixed] };
const target = { kind: "item", step: fixed.id, item: "rim" } as const;

test("a translated path keeps the same arc and moves all absolute controls and ends", () => {
  const moved = moveGeometry(path, design, [3, -2]);
  expect(moved?.input).toEqual({
    ...path,
    x: "3 mm",
    y: "-2 mm",
    segments: [
      path.segments[0],
      {
        ...path.segments[1],
        startHandleX: "1 mm",
        startHandleY: "3 mm",
        endHandleX: "-2 mm",
        endHandleY: "0 mm",
        endX: "-2 mm",
        endY: "-2 mm",
      },
    ],
  });
  if (!moved) throw new Error("Expected a translated path");
  expect(
    readSketch(moved.input, { ...design, parameters: [{ ...design.parameters[0], value: "24 mm" }] }),
  ).toMatchObject({
    curves: [
      { radius: 6, centre: [3, -2] },
      { from: [3, 4], to: [-2, -2] },
    ],
  });
});

test("a named control position blocks only its own coordinate", () => {
  const constrained = { ...path, segments: [path.segments[0], { ...path.segments[1], endX: "-span / 4" }] } as const;
  expect(freeCoordinates(constrained)).toEqual([false, true]);
  expect(moveGeometry(constrained, design, [2, 0])).toBeUndefined();
  const moved = moveGeometry(constrained, design, [2, 3]);
  expect(moved?.input).toMatchObject({
    x: "0 mm",
    y: "3 mm",
    segments: [path.segments[0], { endX: "-span / 4", endY: "3 mm" }],
  });
});

test("a line slides along the tangent without changing its angle, length or named axis", () => {
  const input = { ...line, x: "-10 mm", links: [{ kind: "tangent", item: "leg", target, side: "left" }] } as const;
  expect(moveGeometry(input, linked, [2, 7])?.shape).toMatchObject({ x: -8, y: -10 });
  expect(moveGeometry(input, linked, [0, 7])).toBeUndefined();
  expect(moveGeometry(input, linked, [12, 0])).toBeUndefined();
});

test("a round tangent starts from the resolved center, not the unconstrained seed", () => {
  const input = { ...circle, x: "100 mm", links: [{ kind: "tangent", item: "rim", target }] } as const;
  expect(moveGeometry(input, linked, [-20, 20])?.shape).toMatchObject({ x: 0, y: 20 });
  expect(moveGeometry(input, linked, [-20, 0])).toBeUndefined();
  const vertical = moveGeometry(input, linked, [0, 20]);
  expect(vertical?.shape.x).toBeCloseTo(Math.sqrt(200), 8);
  expect(vertical?.shape.y).toBeCloseTo(Math.sqrt(200), 8);
});

test("translation preserves precise literals, named sizes and guide coordinates", () => {
  const input = {
    ...circle,
    x: "1 in",
    y: " 1 cm ",
    construction: [{ id: "axis", startX: "1 mm", startY: "0 mm", endX: "1 mm", endY: "5 mm" }],
  };
  const moved = moveGeometry(input, design, [0.0000123, 0]);
  expect(moved?.shape.x).toBeCloseTo(25.4000123, 10);
  expect(moved?.input).toMatchObject({ y: input.y, diameter: "span", construction: input.construction });
});

test("no coordinates are rewritten when a position link or anchor prevents motion", () => {
  const anchored = { ...base, shape: "rectangle", width: "span", height: "8 mm", anchor: "origin" } as const;
  expect(freeCoordinates(anchored)).toEqual([false, false]);
  expect(moveGeometry(anchored, design, [1, 1])).toBeUndefined();
  for (const kind of ["concentric", "touching", "midpoint", "symmetric"] as const)
    expect(freeCoordinates({ ...circle, links: [{ kind, item: "rim", target }] })).toEqual([false, false]);
  expect(freeCoordinates({ ...circle, links: [{ kind: "equalRadius", item: "rim", target }] })).toEqual([true, true]);
});

test("invalid sources and destructive translations are refused", () => {
  expect(moveGeometry({ ...circle, diameter: "-1 mm" }, design, [1, 0])).toBeUndefined();
  expect(moveGeometry(line, design, [Infinity, 0])).toBeUndefined();
  expect(moveGeometry(line, design, [NaN, 0])).toBeUndefined();
  expect(moveGeometry(line, design, [1e30, 0])).toBeUndefined();
  expect(moveGeometry(line, design, [0, 0])).toBeUndefined();
});
