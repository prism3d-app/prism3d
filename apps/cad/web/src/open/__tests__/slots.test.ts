import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import type { ExtrudeInput } from "../../build/extrude";
import { EMPTY_DESIGN } from "../../design/design";
import { freshStorage } from "../../drafts/__tests__/fresh";
import { sketchInputOf, writeSketchInput } from "../../sketch/sketch";
import type { SlotAt } from "../../sketch/slot";
import type { OpenDesign } from "../open-design";
import { body, cut, newOpen, plate, profile, view } from "./cut-fixture";

beforeEach(freshStorage);

const id = "s_outline";
const solid = "s_raise/1";
const slot: SlotAt<string> = {
  shape: "slot",
  plane: "xy",
  x: "10 mm",
  y: "10 mm",
  spacing: " pitch * 2 ",
  width: "5 mm - 1 mm",
  angle: "-60 deg / 2",
};
const pitch = { id: "p_pitch", name: "pitch", kind: "length", value: "3 mm", note: "" } as const;
const design = { ...EMPTY_DESIGN, parameters: [pitch] };
const add = { type: "step.add", step: "sketch", id, name: "Slot", input: writeSketchInput(slot) };
const extrusion: ExtrudeInput = { profile: { kind: "step", step: id }, distance: "3 mm" };
const raise = { type: "step.add", step: "extrude", id: "s_raise", name: "Raise", input: extrusion };

async function volume(opened: OpenDesign, number: number, chosen: string) {
  const measured = await opened.measure(number, [{ body: chosen, kind: "body", index: 0 }]);
  if (measured?.kind !== "body") throw new Error("Expected a solid measurement");
  return measured.volumeMm3;
}

const names = (opened: OpenDesign) => opened.drawing.selection.models[0]?.parts?.topology.faces.flatMap((f) => f.names);

test("a rotated slot reopens with its formula sources and rebuilds with exact volume and four named walls", async () => {
  const initial = newOpen(design);
  let copy: OpenDesign | undefined;
  try {
    expect(await initial.run(add)).toEqual({ ok: true, value: [id] });
    expect(await initial.run(raise)).toEqual({ ok: true, value: ["s_raise"] });
    await view(initial, 3, [solid]);
    const packed = await initial.pack();
    if (!packed) throw new Error("Expected a slot package");
    const reopened = newOpen(packed);
    copy = reopened;
    await view(reopened, 1, [solid]);
    const step = reopened.shown.state.design.steps[0];
    if (!step) throw new Error("Expected the reopened slot");
    expect(step).toMatchObject({ id, type: "sketch", version: 12, input: slot });
    expect(sketchInputOf(step)).toEqual(slot);
    expect(await volume(reopened, 1, solid)).toBeCloseTo(72 + 12 * Math.PI, 6);
    expect(names(reopened)?.sort()).toEqual([
      "s_raise/end",
      "s_raise/side/cap_end",
      "s_raise/side/cap_start",
      "s_raise/side/side_a",
      "s_raise/side/side_b",
      "s_raise/start",
    ]);
    expect(await reopened.run({ type: "parameter.change", parameter: pitch.id, value: "4 mm" })).toEqual({
      ok: true,
      value: [],
    });
    await view(reopened, 2, [solid]);
    expect(await volume(reopened, 2, solid)).toBeCloseTo(96 + 12 * Math.PI, 6);
    reopened.undo();
    await view(reopened, 3, [solid]);
    expect(await volume(reopened, 3, solid)).toBeCloseTo(72 + 12 * Math.PI, 6);
  } finally {
    copy?.close();
    initial.close();
  }
});

test("a face-supported slot cuts inward with exact curved walls and undo restores the named plate", async () => {
  const face = { kind: "face", face: "s_plate/end" } as const;
  const opened = newOpen({
    ...design,
    steps: [profile("s_base", 0, 0, 30, 20), plate],
    bodies: [{ id: body, name: "Plate" }],
  });
  const command = cut("3 mm");
  try {
    await view(opened, 1);
    expect(await opened.run({ ...add, input: writeSketchInput({ ...slot, face }) })).toEqual({ ok: true, value: [id] });
    await view(opened, 2);
    expect(opened.shown.sketchFrames?.get(id)).toMatchObject({ origin: [0, 0, 10], support: body });
    expect(await opened.run({ ...command, input: { ...command.input, reverse: true } })).toEqual({
      ok: true,
      value: ["s_cutout"],
    });
    await view(opened, 3);
    expect(await volume(opened, 3, body)).toBeCloseTo(5928 - 12 * Math.PI, 6);
    expect(names(opened)).toEqual(expect.arrayContaining(["s_cutout/side/cap_end", "s_cutout/side/cap_start"]));
    opened.undo();
    await view(opened, 4);
    expect(await volume(opened, 4, body)).toBeCloseTo(6000, 6);
  } finally {
    opened.close();
  }
});

test("the worker distinguishes a wrong angle unit from an impossible slot and rebuilds after repair", async () => {
  const opened = newOpen(design);
  try {
    expect(await opened.run({ ...add, input: { ...slot, angle: "pitch" } })).toMatchObject({
      ok: false,
      refusal: { code: "formula", field: "input.angle", reason: "kind" },
    });
    expect(await opened.run({ ...add, input: { ...slot, spacing: "0 mm" } })).toEqual({ ok: true, value: [id] });
    await waitFor(() => expect(opened.shown.failures.get(id)).toEqual({ reason: "impossible", items: [] }));
    expect(await opened.run({ type: "step.change", step: id, input: slot })).toEqual({ ok: true, value: [] });
    await view(opened, 3, []);
  } finally {
    opened.close();
  }
});
