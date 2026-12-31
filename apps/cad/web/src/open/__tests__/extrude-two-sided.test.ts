import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import { extrusionInputOf } from "../../build/extrude";
import { EMPTY_DESIGN } from "../../design/design";
import { readDesign, writeDesign } from "../../design/document";
import { readStepInput, StepTypes } from "../../design/step-types";
import { freshStorage } from "../../drafts/__tests__/fresh";
import { readPackage, writePackage } from "../../package/package";
import { STEP_TYPES } from "../../step-types";
import type { Drawn } from "../drawing";
import type { OpenDesign } from "../open-design";
import { newOpen, profile, view } from "./cut-fixture";

beforeEach(freshStorage);

const flat = profile("s_outline", 0, 0, 3, 4);
const sketch = {
  ...flat,
  version: 10,
  input: {
    ...flat.input,
    plane: "xz",
    placement: { distance: "7 mm", angle: "0 deg", axis: "across" },
  },
};
const design = {
  ...EMPTY_DESIGN,
  parameters: [
    { id: "p_rise", name: "rise", kind: "length", value: "3 mm", note: "" },
    { id: "p_back", name: "back", kind: "length", value: "2 mm", note: "" },
  ] as const,
  steps: [sketch],
};
const input = {
  profile: { kind: "step", step: sketch.id },
  distance: " rise * 2 ",
  oppositeDistance: "back + 1 mm",
} as const;
const add = { type: "step.add", step: "extrude", id: "s_span", name: "Span", input };
const id = `${add.id}/1`;
const saved = {
  id: add.id,
  type: "extrude",
  version: 6,
  name: add.name,
  enabled: true,
  madeBy: "person",
  input,
} as const;
const changeBack = (value: string) => ({ type: "parameter.change", parameter: "p_back", value });

function yRange(points: Float32Array) {
  const ys = points.filter((_, at) => at % 3 === 1);
  return [Math.min(...ys), Math.max(...ys)] as const;
}

function previewRange(packet: Drawn | undefined) {
  if (packet?.status !== "ready") throw new Error("Expected a preview");
  expect(packet.bodies.map(({ id }) => id)).toEqual(["s_preview/1"]);
  const points = packet.bodies[0]?.mesh?.points;
  if (!points) throw new Error("Expected a preview mesh");
  return yRange(points);
}

async function expectSpan(open: OpenDesign, revision: number, bounds: readonly [number, number], volume: number) {
  await view(open, revision, [id]);
  const [solid] = open.drawing.selection.models;
  if (!solid) throw new Error("Expected one drawn solid");
  expect(yRange(solid.mesh.points)).toEqual(bounds);
  expect(await open.measure(revision, [{ body: id, kind: "body", index: 0 }])).toMatchObject({
    kind: "body",
    volumeMm3: expect.closeTo(volume, 6),
  });
}

test("two-sided input normalizes at v6, preserves both formulas and is opaque to v5", () => {
  const reversedFields = { oppositeDistance: input.oppositeDistance, distance: input.distance, profile: input.profile };
  const shuffled = { ...design, steps: [sketch, { ...saved, input: reversedFields }] };
  const source = writeDesign(shuffled);
  const read = readDesign(source, STEP_TYPES);
  if (read.status !== "ready") throw new Error(read.status);
  expect(read).toEqual({ status: "ready", design: { ...design, steps: [sketch, saved] }, unavailable: [] });
  expect(Object.keys(read.design.steps[1]?.input ?? {})).toEqual(["profile", "distance", "oppositeDistance"]);
  expect(extrusionInputOf(saved)).toBeUndefined(); // The one-sided editor must not discard Side 2.

  const legacy = { ...saved, version: 5 };
  const priorType = STEP_TYPES.find(legacy);
  const sketchType = STEP_TYPES.find(sketch);
  if (!priorType || !sketchType) throw new Error("Expected the v5 and sketch schemas");
  expect(readDesign(source, new StepTypes([priorType, sketchType]))).toEqual({
    status: "ready",
    design: shuffled,
    unavailable: [saved.id],
  });
  expect(readDesign(writeDesign({ ...design, steps: [sketch, legacy] }), STEP_TYPES)).toEqual({
    status: "damaged",
    field: "steps.1.input.oppositeDistance",
  });
});

test("two-sided fixed input refuses a missing first distance, a direction flag or mixed end conditions", () => {
  const schema = STEP_TYPES.latest("extrude");
  if (!schema) throw new Error("Expected the latest Extrude schema");
  for (const [given, field] of [
    [{ ...input, distance: undefined }, "input.distance"],
    [{ ...input, oppositeDistance: null }, "input.oppositeDistance"],
    [{ ...input, reverse: false }, "input.reverse"],
    [{ ...input, end: "through" }, "input.end"],
    [{ ...input, end: "face", endFace: { kind: "face", face: "s_other/end" } }, "input.end"],
    [{ ...input, endFace: { kind: "face", face: "s_other/end" } }, "input.endFace"],
  ] as const)
    expect(readStepInput(schema, given)).toEqual({ ok: false, field });
});

test("preview and replay make one solid over the asymmetric interval on a displaced sketch", async () => {
  const open = newOpen(design);
  try {
    await view(open, 1, []);
    const shown = open.shown;
    // The XZ sketch lies at Y = -7 with normal -Y. Sides 1 and 2 reach 6 mm and 3 mm, respectively.
    expect(previewRange(await open.previewExtrude(1, input))).toEqual([-13, -4]);
    expect(open.shown).toBe(shown);
    expect(await open.run(add)).toEqual({ ok: true, value: [saved.id] });
    await expectSpan(open, 2, [-13, -4], 108);
    const faces = open.drawing.selection.models[0]?.parts?.topology.faces ?? [];
    expect(faces.find(({ names }) => names.some((name) => name === "s_span/start"))?.centre[1]).toBeCloseTo(-4, 6);
    expect(faces.find(({ names }) => names.some((name) => name === "s_span/end"))?.centre[1]).toBeCloseTo(-13, 6);
    expect(open.shown.state.design.steps).toEqual([sketch, saved]);
    open.undo();
    await view(open, 3, []);
    expect(open.shown.state.design.steps).toEqual([sketch]);
  } finally {
    open.close();
  }
});

test("a source-only reopen evaluates each saved formula and changing one leaves the other cap fixed", async () => {
  const open = newOpen({ ...design, steps: [sketch, saved] });
  let copy: OpenDesign | undefined;
  try {
    await expectSpan(open, 1, [-13, -4], 108);
    const file = await open.pack();
    if (!file) throw new Error("Expected a saved design");
    const packed = await readPackage(file, STEP_TYPES);
    if (packed.status !== "ready") throw new Error(packed.status);
    expect(packed.design.steps[1]).toEqual(saved);
    const source = await writePackage({ design: packed.design, files: packed.files });
    if (!source) throw new Error("Expected a source-only design");

    copy = newOpen(source);
    await expectSpan(copy, 1, [-13, -4], 108);
    expect(await copy.run(changeBack("4 mm"))).toEqual({ ok: true, value: [] });
    await expectSpan(copy, 2, [-13, -2], 132);
    expect(copy.shown.state.design.steps[1]).toEqual(saved);
  } finally {
    copy?.close();
    open.close();
  }
});

test("both lengths must be positive in preview and a failed parameter rebuild keeps the committed solid", async () => {
  const open = newOpen({ ...design, steps: [sketch, saved] });
  try {
    await expectSpan(open, 1, [-13, -4], 108);
    const shown = open.shown;
    const drawing = open.drawing.bodies;
    for (const bad of [
      { ...input, distance: "0 mm" },
      { ...input, oppositeDistance: "-1 mm" },
      { ...input, oppositeDistance: "1 mm / 0" },
    ])
      expect(await open.previewExtrude(1, bad)).toBeUndefined();
    expect(await open.run({ ...add, id: "s_invalid", input: { ...input, oppositeDistance: "1 mm / 0" } })).toEqual({
      ok: false,
      refusal: { code: "formula", field: "input.oppositeDistance", reason: "not-finite", at: 0 },
    });
    expect(open.shown).toBe(shown);
    expect(await open.run(changeBack("-1 mm"))).toEqual({ ok: true, value: [] });
    await waitFor(() => expect(open.shown.failures.get(saved.id)).toEqual({ reason: "impossible", items: [] }));
    expect(open.shown.view).toEqual({ number: 1, bodies: [id] });
    expect(open.drawing.bodies).toBe(drawing);
    expect(await open.run(changeBack("3 mm"))).toEqual({ ok: true, value: [] });
    await expectSpan(open, 3, [-13, -3], 120);
  } finally {
    open.close();
  }
});
