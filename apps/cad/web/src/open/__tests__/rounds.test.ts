import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import type { ExtrudeInput } from "../../build/extrude";
import { EMPTY_DESIGN, type Step } from "../../design/design";
import { readStepInput } from "../../design/step-types";
import { freshStorage } from "../../drafts/__tests__/fresh";
import type { LineAt } from "../../sketch/line";
import type { PathAt } from "../../sketch/path";
import { sketchInputOf } from "../../sketch/sketch";
import { STEP_TYPES } from "../../step-types";
import type { OpenDesign } from "../open-design";
import { newOpen, view } from "./cut-fixture";

beforeEach(freshStorage);

const id = "s_outline";
const solid = "s_raise/1";
const radius = { id: "p_radius", name: "radius", kind: "length", value: "2 mm", note: "" } as const;
const design = { ...EMPTY_DESIGN, parameters: [radius] };
const anchor = { plane: "xy", x: "2 mm - 2 mm", y: "0 mm" } as const;
const rectangle = { ...anchor, shape: "rectangle", width: "10 mm", height: "10 mm" } as const;
const line = (id: string, length: string, angle: string) => ({ id, length, angle });
const east = line("east", "5 mm * 2", "0 deg");
const north = line("north", "10 mm", "180 deg / 2");
const chain: LineAt<string> = { ...anchor, shape: "line", segments: [east, north] };
const path: PathAt<string> = {
  ...anchor,
  shape: "path",
  segments: [
    { ...east, kind: "line" },
    { ...north, kind: "line" },
    { ...line("west", "8 mm", "180 deg"), kind: "line" },
    { kind: "arc", id: "rim", radius: "2 mm", start: "90 deg", sweep: "90 deg" },
  ],
  close: "left",
};
const baseRound = { after: "east", id: "toe", radius: " radius + 0 mm " };
const add = (input: Step["input"]) => ({ type: "step.add", step: "sketch", id, name: "Outline", input });
const change = (input: Step["input"]) => ({ type: "step.change", step: id, input });
const extrusion: ExtrudeInput = { profile: { kind: "step", step: id }, distance: "3 mm" };
const raise = { type: "step.add", step: "extrude", id: "s_raise", name: "Raise", input: extrusion };
const sideNames = (opened: OpenDesign) =>
  opened.drawing.selection.models[0]?.parts?.topology.faces.flatMap(({ names }) => names).sort();

async function expectVolume(opened: OpenDesign, number: number, volumeMm3: number) {
  const measured = await opened.measure(number, [{ body: solid, kind: "body", index: 0 }]);
  expect(measured).toMatchObject({ kind: "body", volumeMm3: expect.closeTo(volumeMm3, 6) });
}

test("a closed rounded path replays its original formulas and extrudes named planar and curved sides", async () => {
  const rounded = { ...path, rounds: [baseRound, { after: "left", id: "seam", radius: "1 mm" }] };
  const initial = newOpen(design);
  let copy: OpenDesign | undefined;
  try {
    expect(await initial.run(add(rounded))).toEqual({ ok: true, value: [id] });
    expect(await initial.run(raise)).toEqual({ ok: true, value: ["s_raise"] });
    await view(initial, 3, [solid]);
    const packed = await initial.pack();
    if (!packed) throw new Error("Expected a rounded path package");
    copy = newOpen(packed);
    await view(copy, 1, [solid]);
    const step = copy.shown.state.design.steps[0];
    if (!step) throw new Error("Expected a reopened path");
    expect(step).toMatchObject({ id, type: "sketch", version: 13 });
    expect(sketchInputOf(step)).toEqual(rounded);
    await expectVolume(copy, 1, 300 - 27 * (1 - Math.PI / 4));
    expect(sideNames(copy)).toEqual(
      ["end", "side/east", "side/left", "side/north", "side/rim", "side/seam", "side/toe", "side/west", "start"].map(
        (name) => `s_raise/${name}`,
      ),
    );
    expect(await copy.run({ type: "parameter.change", parameter: radius.id, value: "3 mm" })).toEqual({
      ok: true,
      value: [],
    });
    await view(copy, 2, [solid]);
    await expectVolume(copy, 2, 300 - 42 * (1 - Math.PI / 4));
  } finally {
    copy?.close();
    initial.close();
  }
});

test("undoing a rectangle round restores the sharp solid without replacing its named sides", async () => {
  const opened = newOpen(design);
  try {
    expect(await opened.run(add(rectangle))).toEqual({ ok: true, value: [id] });
    expect(await opened.run(raise)).toEqual({ ok: true, value: ["s_raise"] });
    await view(opened, 3, [solid]);
    const originalNames = sideNames(opened);
    expect(await opened.run(change({ ...rectangle, rounds: [{ ...baseRound, after: "left" }] }))).toEqual({
      ok: true,
      value: [],
    });
    await view(opened, 4, [solid]);
    await expectVolume(opened, 4, 300 - 12 * (1 - Math.PI / 4));
    expect(sideNames(opened)).toEqual(
      ["end", "side/back", "side/front", "side/left", "side/right", "side/toe", "start"].map(
        (name) => `s_raise/${name}`,
      ),
    );
    opened.undo();
    await view(opened, 5, [solid]);
    await expectVolume(opened, 5, 300);
    expect(sideNames(opened)).toEqual(originalNames);
    expect(opened.shown.state.design.steps[0]?.input).toEqual(rectangle);
  } finally {
    opened.close();
  }
});

test("the worker refuses a radius in angle units, and an oversized round can be repaired without closing the chain", async () => {
  const opened = newOpen(design);
  try {
    expect(await opened.run(add({ ...chain, rounds: [{ ...baseRound, radius: "90 deg" }] }))).toMatchObject({
      ok: false,
      refusal: { code: "formula", field: "input.rounds.0.radius", reason: "kind" },
    });
    expect(await opened.run(add({ ...chain, rounds: [{ ...baseRound, radius: "10 mm" }] }))).toEqual({
      ok: true,
      value: [id],
    });
    await waitFor(() => expect(opened.shown.failures.get(id)).toEqual({ reason: "impossible", items: [] }));
    expect(await opened.run(change({ ...chain, rounds: [baseRound] }))).toEqual({ ok: true, value: [] });
    await view(opened, 3, []);
    expect(await opened.previewExtrude(3, extrusion)).toBeUndefined();
  } finally {
    opened.close();
  }
});

test.each([1, 2, 3, 4, 5, 6])(
  "sketch version %i refuses rounds and accepts its original rectangle fields",
  (version) => {
    const schema = STEP_TYPES.find({ type: "sketch", version });
    if (!schema) throw new Error("Expected a registered sketch schema");
    const { shape, ...base } = rectangle;
    const original = version === 1 ? base : { ...base, shape };
    expect(readStepInput(schema, original)).toEqual({ ok: true, value: original });
    expect(readStepInput(schema, { ...original, rounds: [{ ...baseRound, after: "left" }] })).toEqual({
      ok: false,
      field: "input.rounds",
    });
  },
);

test.each([
  [{ ...chain, close: "toe", rounds: [baseRound] }, "input.rounds.0.id"],
  [{ ...chain, rounds: [baseRound, { ...baseRound, after: "north" }] }, "input.rounds.1.id"],
  [{ ...chain, rounds: [baseRound, { ...baseRound, id: "other" }] }, "input.rounds.1.after"],
  [{ ...rectangle, rounds: [{ ...baseRound, after: "left", id: "front" }] }, "input.rounds.0.id"],
  [{ ...anchor, shape: "circle", diameter: "4 mm", rounds: [] }, "input.rounds"],
  [{ ...anchor, shape: "slot", spacing: "4 mm", width: "2 mm", angle: "0 deg", rounds: [] }, "input.rounds"],
] as const)("v7 rejects an ambiguous or unsupported round input %#", (input, field) => {
  const schema = STEP_TYPES.find({ type: "sketch", version: 7 });
  if (!schema) throw new Error("Expected a registered v7 sketch schema");
  expect(readStepInput(schema, input)).toEqual({ ok: false, field });
});
