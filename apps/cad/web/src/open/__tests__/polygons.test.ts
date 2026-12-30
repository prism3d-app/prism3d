import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import type { ExtrudeInput } from "../../build/extrude";
import { EMPTY_DESIGN, type Step } from "../../design/design";
import { freshStorage } from "../../drafts/__tests__/fresh";
import type { PolygonAt } from "../../sketch/polygon";
import { sketchInputOf, writeSketchInput } from "../../sketch/sketch";
import type { OpenDesign } from "../open-design";
import { body, cut, newOpen, plate, profile, view } from "./cut-fixture";

beforeEach(freshStorage);

const id = "s_outline";
const solid = "s_raise/1";
const polygon: PolygonAt<string> = {
  shape: "polygon",
  plane: "xz",
  x: " 12 mm - 2 mm ",
  y: "10 mm",
  sides: " teeth * 2 ",
  radius: "2 mm + 2 mm",
  angle: "-90 deg / 3",
};
const teeth = { id: "p_teeth", name: "teeth", kind: "number", value: "3", note: "" } as const;
const design = { ...EMPTY_DESIGN, parameters: [teeth] };
const add = { type: "step.add", step: "sketch", id, name: "Polygon", input: writeSketchInput(polygon) };
const extrusion: ExtrudeInput = { profile: { kind: "step", step: id }, distance: "3 mm" };
const raise = { type: "step.add", step: "extrude", id: "s_raise", name: "Raise", input: extrusion };
const names = (opened: OpenDesign) =>
  opened.drawing.selection.models[0]?.parts?.topology.faces.flatMap((face) => face.names).sort();

async function expectVolume(opened: OpenDesign, number: number, chosen: string, volumeMm3: number) {
  expect(await opened.measure(number, [{ body: chosen, kind: "body", index: 0 }])).toMatchObject({
    kind: "body",
    volumeMm3: expect.closeTo(volumeMm3, 6),
  });
}

test("an extruded hexagon reopens with its original formulas, exact volume, and ordinal named faces", async () => {
  const initial = newOpen(design);
  let copy: OpenDesign | undefined;
  try {
    expect(await initial.run(add)).toEqual({ ok: true, value: [id] });
    expect(await initial.run(raise)).toEqual({ ok: true, value: ["s_raise"] });
    await view(initial, 3, [solid]);
    const packed = await initial.pack();
    if (!packed) throw new Error("Expected a polygon package");
    copy = newOpen(packed);
    await view(copy, 1, [solid]);
    const step = copy.shown.state.design.steps[0];
    if (!step) throw new Error("Expected a reopened polygon sketch");
    expect(step).toMatchObject({ id, type: "sketch", version: 13, input: polygon });
    expect(sketchInputOf(step)).toEqual(polygon);
    await expectVolume(copy, 1, solid, 72 * Math.sqrt(3));
    expect(names(copy)).toEqual([
      "s_raise/end",
      "s_raise/side/side_1",
      "s_raise/side/side_2",
      "s_raise/side/side_3",
      "s_raise/side/side_4",
      "s_raise/side/side_5",
      "s_raise/side/side_6",
      "s_raise/start",
    ]);
  } finally {
    copy?.close();
    initial.close();
  }
});

test("a polygon cuts from a named face of a saved v7 rounded sketch without migrating it", async () => {
  const base = profile("s_base", 0, 0, 30, 20);
  const rounded: Step = {
    ...base,
    version: 7,
    input: { ...base.input, rounds: [{ after: "left", id: "toe", radius: "1 mm + 1 mm" }] },
  };
  const opened = newOpen({ ...design, steps: [rounded, plate], bodies: [{ id: body, name: "Plate" }] });
  const face = { kind: "face", face: "s_plate/end" } as const;
  const command = cut("3 mm");
  const plateVolume = 6000 - 40 * (1 - Math.PI / 4);
  try {
    await view(opened, 1);
    await expectVolume(opened, 1, body, plateVolume);
    expect(await opened.run({ ...add, input: writeSketchInput({ ...polygon, plane: "xy", face }) })).toEqual({
      ok: true,
      value: [id],
    });
    await view(opened, 2);
    expect(opened.shown.sketchFrames?.get(id)).toMatchObject({ origin: [0, 0, 10], support: body });
    expect(await opened.run({ ...command, input: { ...command.input, reverse: true } })).toEqual({
      ok: true,
      value: ["s_cutout"],
    });
    await view(opened, 3);
    await expectVolume(opened, 3, body, plateVolume - 72 * Math.sqrt(3));
    expect(names(opened)).toEqual(expect.arrayContaining(["s_plate/side/toe", "s_cutout/side/side_6"]));
    expect(opened.shown.state.design.steps[0]).toEqual(rounded);
  } finally {
    opened.close();
  }
});

test("wrong units are refused, and undo restores an extrusion blocked by a non-integer side count", async () => {
  const opened = newOpen(design);
  try {
    expect(await opened.run({ ...add, input: { ...polygon, sides: "6 mm" } })).toMatchObject({
      ok: false,
      refusal: { code: "formula", field: "input.sides", reason: "kind" },
    });
    expect(opened.shown.state.design.steps).toEqual([]);
    expect(await opened.run(add)).toEqual({ ok: true, value: [id] });
    expect(await opened.run(raise)).toEqual({ ok: true, value: ["s_raise"] });
    await view(opened, 3, [solid]);
    const originalNames = names(opened);
    expect(await opened.run({ type: "parameter.change", parameter: teeth.id, value: "2.7" })).toEqual({
      ok: true,
      value: [],
    });
    await waitFor(() => {
      expect(opened.shown).toMatchObject({
        isBuilding: false,
        state: { number: 4 },
        view: { number: 3, bodies: [solid] },
      });
      expect(opened.shown.failures.get(id)).toEqual({ reason: "impossible", items: [] });
      expect(opened.shown.failures.get("s_raise")).toEqual({ reason: "source", step: id });
    });
    expect(await opened.previewExtrude(3, extrusion)).toBeUndefined();
    opened.undo();
    await view(opened, 5, [solid]);
    await expectVolume(opened, 5, solid, 72 * Math.sqrt(3));
    expect(names(opened)).toEqual(originalNames);
  } finally {
    opened.close();
  }
});
