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
const span = { id: "p_span", name: "span", kind: "length", value: "10 mm", note: "" } as const;
const design = { ...EMPTY_DESIGN, parameters: [span] };
const axis = { id: "axis", startX: " span / 2 ", startY: "-2 mm", endX: "span / 2", endY: "6 mm" } as const;
const diagonal = { id: "diagonal", startX: "0 mm", startY: "0 mm", endX: "span", endY: "4 mm" } as const;
const triangle = {
  shape: "line",
  plane: "xy",
  x: "0 mm",
  y: "0 mm",
  segments: [
    { id: "base", length: "span", angle: "0 deg" },
    { id: "rise", length: "4 mm", angle: "90 deg" },
  ],
  close: "back",
} as const;
const guided = { ...triangle, construction: [axis, diagonal] };
const add = { type: "step.add", step: "sketch", id, name: "Outline", input: guided };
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
const names = (open: OpenDesign) =>
  open.drawing.selection.models[0]?.parts?.topology.faces.flatMap((face) => face.names).sort();

async function expectVolume(open: OpenDesign, number: number, volumeMm3: number) {
  expect(await open.measure(number, [{ body: solid, kind: "body", index: 0 }])).toMatchObject({
    kind: "body",
    volumeMm3: expect.closeTo(volumeMm3, 6),
  });
}

test("construction lines reopen with their formulas and never change the solid made from the outline", async () => {
  const initial = newOpen(design);
  let copy: OpenDesign | undefined;
  try {
    expect(await initial.run(add)).toEqual({ ok: true, value: [id] });
    expect(await initial.run(raise)).toEqual({ ok: true, value: ["s_raise"] });
    await view(initial, 3, [solid]);
    await expectVolume(initial, 3, 60);
    // The diagonal guide crosses the outline; no face is named after it or the axis.
    expect(names(initial)).toEqual([
      "s_raise/end",
      "s_raise/side/back",
      "s_raise/side/base",
      "s_raise/side/rise",
      "s_raise/start",
    ]);

    const packed = await initial.pack();
    if (!packed) throw new Error("Expected a package with the guided sketch");
    copy = newOpen(packed);
    await view(copy, 1, [solid]);
    const step = copy.shown.state.design.steps[0];
    if (!step) throw new Error("Expected the reopened sketch");
    expect(step).toEqual(saved(guided, 14));
    expect(sketchInputOf(step)).toEqual(guided);
    await expectVolume(copy, 1, 60);

    const plain = { type: "step.change", step: id, input: triangle };
    expect(await copy.run(plain)).toEqual({ ok: true, value: [] });
    await view(copy, 2, [solid]);
    await expectVolume(copy, 2, 60);
    expect(names(copy)).toEqual(names(initial));
    copy.undo();
    await waitFor(() => expect(copy?.shown.state.design.steps[0]).toEqual(saved(guided, 14)));
  } finally {
    copy?.close();
    initial.close();
  }
});

test("a guide that loses its length fails its sketch, keeps the last solid, and undo repairs it", async () => {
  const lone = { ...triangle, construction: [{ ...axis, startY: "span - 12 mm" }] };
  const opened = newOpen(design);
  try {
    expect(await opened.run({ ...add, input: lone })).toEqual({ ok: true, value: [id] });
    expect(await opened.run(raise)).toEqual({ ok: true, value: ["s_raise"] });
    await view(opened, 3, [solid]);
    await expectVolume(opened, 3, 60);
    // At 18 mm the guide starts where it ends, although the outline itself is still sound.
    const grow = { type: "parameter.change", parameter: span.id, value: "18 mm" };
    expect(await opened.run(grow)).toEqual({ ok: true, value: [] });
    await waitFor(() => {
      expect(opened.shown).toMatchObject({ isBuilding: false, state: { number: 4 }, view: { number: 3 } });
      expect(opened.shown.failures.get(id)).toEqual({ reason: "impossible", items: [] });
      expect(opened.shown.failures.get("s_raise")).toEqual({ reason: "source", step: id });
    });
    opened.undo();
    await view(opened, 5, [solid]);
    await expectVolume(opened, 5, 60);
  } finally {
    opened.close();
  }
});

test("an earlier sketch takes construction lines only with an explicit upgrade, and bad lines add nothing", async () => {
  const opened = newOpen({ ...design, steps: [saved(triangle, 4)] });
  try {
    await opened.opened;
    const change = { type: "step.change", step: id, input: guided };
    expect(await opened.run(change)).toEqual({ ok: false, refusal: { code: "invalid", field: "input.construction" } });
    const twice = { ...guided, construction: [axis, { ...diagonal, id: "axis" }] };
    expect(await opened.run({ ...change, version: 11, input: twice })).toEqual({
      ok: false,
      refusal: { code: "invalid", field: "input.construction.1.id" },
    });
    const wrong = { ...guided, construction: [{ ...axis, endX: "30 deg" }] };
    expect(await opened.run({ ...change, version: 11, input: wrong })).toMatchObject({
      ok: false,
      refusal: { code: "formula", field: "input.construction.0.endX", reason: "kind" },
    });
    expect(opened.shown.state.design.steps).toEqual([saved(triangle, 4)]);
    expect(await opened.run({ ...change, version: 11 })).toEqual({ ok: true, value: [] });
    expect(opened.shown.state.design.steps[0]).toEqual(saved(guided, 11));
    opened.undo();
    await waitFor(() => expect(opened.shown.state.design.steps).toEqual([saved(triangle, 4)]));
  } finally {
    opened.close();
  }
});
