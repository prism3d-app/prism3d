import { expect, test } from "bun:test";
import { EMPTY_DESIGN } from "../../design/design";
import { readStepInput } from "../../design/step-types";
import { pointOnArc } from "../../engine/arc";
import { profileIssue } from "../../engine/profile";
import { STEP_TYPES } from "../../step-types";
import { readSketch } from "../sketch";
import { type SlotAt, slotShape } from "../slot";

const horizontal: SlotAt<number> = { shape: "slot", plane: "xy", x: 2, y: 3, spacing: 6, width: 4, angle: 0 };
const formulas: SlotAt<string> = {
  shape: "slot",
  plane: "yz",
  x: "-2 mm",
  y: "3 mm",
  spacing: "pitch * 2",
  width: "4 mm",
  angle: "-180 deg / 2",
};

test("two exact semicircles and their shared tangent vertices make one closed profile", () => {
  const slot = slotShape(horizontal);
  if (!slot) throw new Error("Expected a valid slot");
  expect(slot.overallLength).toBe(10);
  expect(slot.curves).toEqual([
    { kind: "line", item: "side_a", from: [2, 1], to: [8, 1] },
    {
      kind: "arc",
      item: "cap_end",
      from: [8, 1],
      to: [8, 5],
      centre: [8, 3],
      radius: 2,
      start: -Math.PI / 2,
      sweep: Math.PI,
    },
    { kind: "line", item: "side_b", from: [8, 5], to: [2, 5] },
    {
      kind: "arc",
      item: "cap_start",
      from: [2, 5],
      to: [2, 1],
      centre: [2, 3],
      radius: 2,
      start: Math.PI / 2,
      sweep: Math.PI,
    },
  ]);
  expect(pointOnArc(slot.curves[1], 0.5)).toEqual([10, 3]);
  expect(pointOnArc(slot.curves[3], 0.5)).toEqual([0, 3]);
  expect(profileIssue(slot)).toBeUndefined();
});

test("slot formulas retain their signed axis, centre and named face in the resolved sketch", () => {
  const face = { kind: "face", face: "s_base/end" } as const;
  const slot = readSketch(
    { ...formulas, face },
    {
      ...EMPTY_DESIGN,
      parameters: [{ id: "p_pitch", name: "pitch", kind: "length", value: "3 mm", note: "" }],
    },
  );
  if (slot?.shape !== "slot") throw new Error("Expected a resolved slot");
  expect(slot).toMatchObject({
    shape: "slot",
    plane: "yz",
    x: -2,
    y: 3,
    spacing: 6,
    width: 4,
    angle: -90,
    face,
    overallLength: 10,
  });
  expect(slot.curves[1].centre).toEqual([-2, -3]);
  expect(pointOnArc(slot.curves[1], 0.5)).toEqual([-2, -5]);
  expect(pointOnArc(slot.curves[3], 0.5)).toEqual([-2, 5]);
});

test.each([
  ["zero spacing", { spacing: 0 }],
  ["negative width", { width: -1 }],
  ["non-finite angle", { angle: Infinity }],
  ["non-finite origin", { x: NaN }],
  ["overflowing length", { spacing: Number.MAX_VALUE, width: Number.MAX_VALUE }],
  ["lost centre spacing", { x: 2 ** 60 }],
  ["lost side separation", { y: 2 ** 60 }],
  ["collapsed cap bend", { x: 2 ** 60, spacing: 1024 }],
  ["a rounded centre that no longer preserves spacing", { x: 2 ** 54, spacing: 5 }],
  ["a rounded cap that no longer preserves radius", { x: 2 ** 54, spacing: 8, width: 6 }],
  ["sub-tolerance sides", { spacing: 1e-8 }],
  ["sub-tolerance cap diameter", { width: 1e-8 }],
] as const)("a slot with %s has no profile", (_reason, change) => {
  expect(slotShape({ ...horizontal, ...change })).toBeUndefined();
});

test("slots start at v6 and stay available in v7; a saved v5 arc path keeps its inputs", () => {
  const v5 = STEP_TYPES.find({ type: "sketch", version: 5 });
  const v6 = STEP_TYPES.find({ type: "sketch", version: 6 });
  const latest = STEP_TYPES.latest("sketch");
  if (!v5 || !v6 || !latest) throw new Error("Expected versioned sketch types");
  const { shape, plane, x, y } = formulas;
  const path = {
    shape: "path",
    plane,
    x,
    y,
    segments: [{ kind: "arc", id: "rim", radius: "3 mm", start: "0 deg", sweep: "90 deg" }],
  };
  expect(latest.version).toBe(7);
  expect(readStepInput(v5, { shape, plane, x, y })).toEqual({ ok: false, field: "input.shape" });
  expect(readStepInput(v5, path)).toEqual({ ok: true, value: path });
  expect(readStepInput(v6, formulas)).toEqual({ ok: true, value: formulas });
  expect(readStepInput(latest, path)).toEqual({ ok: true, value: path });
  expect(readStepInput(latest, formulas)).toEqual({ ok: true, value: formulas });
});

test.each([
  ["no angle", { ...formulas, angle: undefined }, "input.angle"],
  ["no spacing", { ...formulas, spacing: undefined }, "input.spacing"],
  ["no width", { ...formulas, width: undefined }, "input.width"],
  ["a rectangle height", { ...formulas, height: "5 mm" }, "input.height"],
  ["a circle diameter", { ...formulas, diameter: "5 mm" }, "input.diameter"],
  ["a closing line", { ...formulas, close: "close" }, "input.close"],
  ["custom segments", { ...formulas, segments: [{ id: "lead", length: "1 mm", angle: "0 deg" }] }, "input.segments"],
  ["a derived length", { ...formulas, overallLength: "10 mm" }, "input.overallLength"],
] as const)("a slot with %s is refused at the exact input field", (_reason, input, field) => {
  const type = STEP_TYPES.latest("sketch");
  if (!type) throw new Error("Expected the latest sketch type");
  expect(readStepInput(type, input)).toEqual({ ok: false, field });
});

test("a non-slot sketch cannot use the slot angle or spacing", () => {
  const type = STEP_TYPES.latest("sketch");
  if (!type) throw new Error("Expected the latest sketch type");
  const origin = { plane: "xy", x: "0 mm", y: "0 mm" };
  expect(readStepInput(type, { ...origin, shape: "circle", diameter: "4 mm", angle: "15 deg" })).toEqual({
    ok: false,
    field: "input.angle",
  });
  expect(
    readStepInput(type, { ...origin, shape: "rectangle", width: "4 mm", height: "4 mm", spacing: "1 mm" }),
  ).toEqual({ ok: false, field: "input.spacing" });
});
