import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import type { ExtrudeInput } from "../../build/extrude";
import { EMPTY_DESIGN, type Step } from "../../design/design";
import { freshStorage } from "../../drafts/__tests__/fresh";
import { sketchInputOf } from "../../sketch/sketch";
import type { OpenDesign } from "../open-design";
import { newOpen, view } from "./cut-fixture";

beforeEach(freshStorage);

const id = "s_outline";
const solid = "s_raise/1";
const lift = { id: "p_lift", name: "lift", kind: "length", value: "5 mm", note: "" } as const;
const design = { ...EMPTY_DESIGN, parameters: [lift] };
const flat = { shape: "rectangle", plane: "xy", x: "0 mm", y: "0 mm", width: "10 mm", height: "4 mm" } as const;
const upright = { distance: " lift * 2 ", angle: "30 deg + 60 deg", axis: "across" } as const;
const add = { type: "step.add", step: "sketch", id, name: "Outline", input: { ...flat, placement: upright } };
const extrusion: ExtrudeInput = { profile: { kind: "step", step: id }, distance: "3 mm" };
const raise = { type: "step.add", step: "extrude", id: "s_raise", name: "Raise", input: extrusion };
const saved = (input: Step["input"], version: number): Step => ({
  id,
  type: "sketch",
  version,
  name: "Outline",
  enabled: true,
  madeBy: "person",
  input,
});

/** The corners of the box around the drawn body, to a hundredth of a micrometre. */
function extent(open: OpenDesign) {
  const points = open.drawing.selection.models[0]?.mesh.points ?? new Float32Array();
  const box = [0, 1, 2].map((axis) => {
    const along = [...points].filter((_, at) => at % 3 === axis);
    return [Math.min(...along), Math.max(...along)];
  });
  return [0, 1].map((end) => box.map((range) => Number((range[end] ?? Number.NaN).toFixed(4)) + 0));
}

async function expectVolume(open: OpenDesign, number: number) {
  expect(await open.measure(number, [{ body: solid, kind: "body", index: 0 }])).toMatchObject({
    kind: "body",
    volumeMm3: expect.closeTo(120, 6),
  });
}

const half = Math.SQRT1_2;
const round = (value: number) => Number(value.toFixed(4));

test("a sketch on a moved and tilted plane builds there, follows a changed frame, and reopens with its formulas", async () => {
  const initial = newOpen(design);
  let copy: OpenDesign | undefined;
  try {
    expect(await initial.run(add)).toEqual({ ok: true, value: [id] });
    expect(await initial.run(raise)).toEqual({ ok: true, value: ["s_raise"] });
    await view(initial, 3, [solid]);
    // XY turned a quarter about X is upright like XZ, then moved 10 mm along its direction, −Y.
    expect(extent(initial)).toEqual([
      [0, -13, 0],
      [10, -10, 4],
    ]);
    await expectVolume(initial, 3);

    expect(await initial.run({ type: "parameter.change", parameter: lift.id, value: "1 mm" })).toEqual({
      ok: true,
      value: [],
    });
    await view(initial, 4, [solid]);
    expect(extent(initial)).toEqual([
      [0, -5, 0],
      [10, -2, 4],
    ]);

    const leaning = { distance: "0 mm", angle: "45 deg", axis: "up" } as const;
    const change = { type: "step.change", step: id, input: { ...flat, placement: leaning } };
    expect(await initial.run(change)).toEqual({ ok: true, value: [] });
    await view(initial, 5, [solid]);
    expect(extent(initial)).toEqual([
      [0, 0, round(-10 * half)],
      [round(13 * half), 4, round(3 * half)],
    ]);
    await expectVolume(initial, 5);

    const packed = await initial.pack();
    if (!packed) throw new Error("Expected a package with the tilted sketch");
    copy = newOpen(packed);
    await view(copy, 1, [solid]);
    const step = copy.shown.state.design.steps[0];
    if (!step) throw new Error("Expected the reopened sketch");
    expect(step).toEqual(saved({ ...flat, placement: leaning }, 13));
    expect(sketchInputOf(step)).toEqual({ ...flat, placement: leaning });
    expect(extent(copy)).toEqual(extent(initial));

    initial.undo();
    await view(initial, 6, [solid]);
    expect(initial.shown.state.design.steps[0]).toEqual(saved({ ...flat, placement: upright }, 13));
    expect(extent(initial)).toEqual([
      [0, -5, 0],
      [10, -2, 4],
    ]);
  } finally {
    copy?.close();
    initial.close();
  }
});

test("an earlier sketch moves only with an explicit upgrade, and undo restores its version and place", async () => {
  const design = newOpen({ ...EMPTY_DESIGN, parameters: [lift], steps: [saved(flat, 8)] });
  const moved = { ...flat, placement: { distance: "lift", angle: "0 deg", axis: "across" } };
  try {
    await design.opened;
    expect(await design.run({ type: "step.change", step: id, input: moved })).toEqual({
      ok: false,
      refusal: { code: "invalid", field: "input.placement" },
    });
    expect(await design.run({ type: "step.change", step: id, version: 10, input: moved })).toEqual({
      ok: true,
      value: [],
    });
    expect(await design.run(raise)).toEqual({ ok: true, value: ["s_raise"] });
    await view(design, 3, [solid]);
    expect(extent(design)).toEqual([
      [0, 0, 5],
      [10, 4, 8],
    ]);
    design.undo();
    design.undo();
    await waitFor(() => expect(design.shown.state.design.steps).toEqual([saved(flat, 8)]));
  } finally {
    design.close();
  }
});

test("a placement with the wrong units, an unknown axis, or a face as well is refused and adds nothing", async () => {
  const opened = newOpen(design);
  const placed = (placement: object) => ({ ...add, input: { ...flat, placement } });
  try {
    expect(await opened.run(placed({ ...upright, distance: "30 deg" }))).toMatchObject({
      ok: false,
      refusal: { code: "formula", field: "input.placement.distance", reason: "kind" },
    });
    expect(await opened.run(placed({ ...upright, angle: "lift" }))).toMatchObject({
      ok: false,
      refusal: { code: "formula", field: "input.placement.angle", reason: "kind" },
    });
    expect(await opened.run(placed({ ...upright, axis: "normal" }))).toEqual({
      ok: false,
      refusal: { code: "invalid", field: "input.placement.axis" },
    });
    const face = { kind: "face", face: "s_plate/end" };
    expect(await opened.run({ ...add, input: { ...add.input, face } })).toEqual({
      ok: false,
      refusal: { code: "invalid", field: "input.placement" },
    });
    expect(opened.shown.state.design.steps).toEqual([]);
  } finally {
    opened.close();
  }
});
