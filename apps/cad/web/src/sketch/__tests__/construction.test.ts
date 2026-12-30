import { expect, test } from "bun:test";
import { EMPTY_DESIGN } from "../../design/design";
import { readStepInput } from "../../design/step-types";
import { profileIssue } from "../../engine/profile";
import { STEP_TYPES } from "../../step-types";
import { constructionCurves, readConstruction } from "../construction";
import { readSketch, sketchInputOf } from "../sketch";

const rectangle = { shape: "rectangle", plane: "xy", x: "0 mm", y: "0 mm", width: "10 mm", height: "4 mm" } as const;
const span = { id: "p_span", name: "span", kind: "length", value: "10 mm", note: "" } as const;
const design = { ...EMPTY_DESIGN, parameters: [span] };
const axis = { id: "axis", startX: "span / 2", startY: "-2 mm", endX: "span / 2", endY: "6 mm" } as const;
const diagonal = { id: "diagonal", startX: "0 mm", startY: "0 mm", endX: "span", endY: "4 mm" } as const;

test("construction lines are formulas between two places, and a line without a length is none", () => {
  expect(readConstruction(undefined, design)).toEqual([]);
  expect(readConstruction([axis, diagonal], design)).toEqual([
    { kind: "line", item: "axis", from: [5, -2], to: [5, 6] },
    { kind: "line", item: "diagonal", from: [0, 0], to: [10, 4] },
  ]);
  expect(readConstruction([{ ...axis, endY: "-2 mm" }], design)).toBeUndefined();
  expect(readConstruction([{ ...axis, endX: "30 deg" }], design)).toBeUndefined();
  expect(readConstruction([axis], { ...design, parameters: [{ ...span, value: "span" }] })).toBeUndefined();
  expect(constructionCurves()).toEqual([]);
  expect(
    constructionCurves([{ id: "far", startX: 0, startY: 0, endX: Number.POSITIVE_INFINITY, endY: 0 }]),
  ).toBeUndefined();
});

test("a sketch draws its construction lines but its outline is only its shape", () => {
  const closed = {
    shape: "line",
    plane: "xy",
    x: "0 mm",
    y: "0 mm",
    segments: [
      { id: "base", length: "10 mm", angle: "0 deg" },
      { id: "rise", length: "4 mm", angle: "90 deg" },
    ],
    close: "back",
    construction: [axis, diagonal],
  } as const;
  const shape = readSketch(closed, design);
  if (!shape || !("curves" in shape)) throw new Error("Expected a chain");
  expect(shape.curves.map(({ item }) => item)).toEqual(["base", "rise", "back"]);
  expect(shape.construction?.map(({ item }) => item)).toEqual(["axis", "diagonal"]);
  // The diagonal crosses the triangle and both guides end in the open, yet the profile is sound.
  expect(profileIssue(shape)).toBeUndefined();
  const { close: _, ...open } = closed;
  const left = readSketch(open, design);
  expect(left && "curves" in left && profileIssue(left)).toBe("open");
  expect(readSketch({ ...rectangle, construction: [axis] }, design)).toMatchObject({
    shape: "rectangle",
    construction: [{ item: "axis" }],
  });
  expect(readSketch(rectangle, design)).not.toHaveProperty("construction");
  expect(readSketch({ ...rectangle, construction: [{ ...axis, endY: "-2 mm" }] }, design)).toBeUndefined();
});

test("only version 11 and later keep construction lines, each with its own ID and both ends", () => {
  const [v10, v11] = [10, 11].map((version) => STEP_TYPES.find({ type: "sketch", version }));
  if (!v10 || !v11) throw new Error("Expected registered sketch versions");
  expect(STEP_TYPES.latest("sketch")?.version).toBe(11);
  const guided = { ...rectangle, construction: [axis, diagonal] };
  expect(readStepInput(v10, guided)).toEqual({ ok: false, field: "input.construction" });
  expect(readStepInput(v11, guided)).toEqual({ ok: true, value: guided });
  expect(readStepInput(v11, rectangle)).toEqual({ ok: true, value: rectangle });
  expect(readStepInput(v11, { ...rectangle, construction: [axis, { ...diagonal, id: "axis" }] })).toEqual({
    ok: false,
    field: "input.construction.1.id",
  });
  expect(readStepInput(v11, { ...rectangle, construction: [] })).toEqual({ ok: false, field: "input.construction" });
  const { endY: _, ...short } = axis;
  expect(readStepInput(v11, { ...rectangle, construction: [short] })).toEqual({
    ok: false,
    field: "input.construction.0.endY",
  });
  const face = { kind: "face", face: "s_plate/end" };
  expect(readStepInput(v11, { ...guided, face })).toEqual({ ok: true, value: { ...guided, face } });
  const step = {
    id: "s_guided",
    type: "sketch",
    version: 11,
    name: "Guided",
    enabled: true,
    madeBy: "person",
  } as const;
  expect(sketchInputOf({ ...step, input: guided })).toEqual(guided);
});
