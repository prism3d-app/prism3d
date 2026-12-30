import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import type { SketchFrame } from "../../build/build-step";
import type { CutInput, ExtrudeInput } from "../../build/extrude";
import { EMPTY_DESIGN, type Step } from "../../design/design";
import type { FaceReference } from "../../design/references";
import { freshStorage } from "../../drafts/__tests__/fresh";
import { type SketchInput, sketchInputOf, writeSketchInput } from "../../sketch/sketch";
import { DrawStore } from "../drawing";
import { body, newOpen, plate, profile, view } from "./cut-fixture";

beforeEach(freshStorage);

const top: FaceReference = { kind: "face", face: "s_plate/end" };
const base = profile("s_base", 0, -20, 30, 20);
const patchInput: SketchInput = {
  shape: "rectangle",
  plane: "xy",
  x: "2 mm",
  y: "-12 mm",
  width: "3 mm",
  height: "4 mm",
  face: top,
};
const patch: Step = { ...base, id: "s_patch", name: "Patch", version: 3, input: writeSketchInput(patchInput) };
const pad: ExtrudeInput = { profile: { kind: "step", step: patch.id }, distance: "3 mm" };
const padId = "s_pad1/1";
const addPatch = { type: "step.add", step: patch.type, id: patch.id, name: patch.name, input: patch.input };
const addPad = { type: "step.add", step: "extrude", id: "s_pad1", name: "Pad", input: pad };
const topFrame = (z: number): SketchFrame => ({
  origin: [0, 0, z],
  right: [1, 0, 0],
  up: [0, 1, 0],
  normal: [0, 0, 1],
  support: body,
});
const change = (step: Step, input: Step["input"]) => ({ type: "step.change", step: step.id, input });

function bounds(points: Float32Array | undefined, axis: number) {
  if (!points?.length) throw new Error("Expected a drawn body");
  const along = points.filter((_, index) => index % 3 === axis);
  return [Math.min(...along), Math.max(...along)];
}

test("a native sketch follows the named face when the body thickens, and the pad extrudes outward", async () => {
  const opened = newOpen({ ...EMPTY_DESIGN, steps: [base, plate] });
  try {
    await view(opened, 1);
    expect(await opened.run(addPatch)).toEqual({ ok: true, value: [patch.id] });
    expect(await opened.run(addPad)).toEqual({ ok: true, value: [addPad.id] });
    await view(opened, 3, [body, padId]);
    expect(opened.shown.sketchFrames).toEqual(new Map([[patch.id, topFrame(10)]]));
    const padPoints = () => opened.drawing.bodies.find(({ id }) => String(id) === padId)?.geometry.points;
    const outline = () =>
      opened.sketches.visible(opened.shown.state.design.steps).find(({ id }) => id === patch.id)?.geometry.points;
    expect(bounds(padPoints(), 2)).toEqual([10, 13]);
    expect(bounds(outline(), 2)).toEqual([10, 10]);

    expect(await opened.run(change(plate, { ...plate.input, distance: "17 mm" }))).toEqual({ ok: true, value: [] });
    await view(opened, 4, [body, padId]);
    expect(opened.shown.sketchFrames).toEqual(new Map([[patch.id, topFrame(17)]]));
    expect(bounds(outline(), 2)).toEqual([17, 17]);
    expect(bounds(padPoints(), 2)).toEqual([17, 20]);
    expect(bounds(padPoints(), 0)).toEqual([2, 5]);
    expect(bounds(padPoints(), 1)).toEqual([-12, -8]);
  } finally {
    opened.close();
  }
});

test("a circle on a bottom face uses its outward normal instead of the origin plane's direction", async () => {
  const opened = newOpen({ ...EMPTY_DESIGN, steps: [base, plate] });
  try {
    await view(opened, 1);
    const input: SketchInput = {
      shape: "circle",
      plane: "xy",
      x: "4 mm",
      y: "6 mm",
      diameter: "2 mm",
      face: { kind: "face", face: "s_plate/start" },
    };
    expect(await opened.run({ ...addPatch, input: writeSketchInput(input) })).toEqual({ ok: true, value: [patch.id] });
    expect(await opened.run(addPad)).toEqual({ ok: true, value: [addPad.id] });
    await view(opened, 3, [body, padId]);
    expect(opened.shown.sketchFrames?.get(patch.id)).toEqual({
      origin: [0, 0, 0],
      right: [1, 0, 0],
      up: [0, -1, 0],
      normal: [0, 0, -1],
      support: body,
    });
    const points = opened.drawing.bodies.find(({ id }) => String(id) === padId)?.geometry.points;
    expect(bounds(points, 2)).toEqual([-3, 0]);
  } finally {
    opened.close();
  }
});

const slot: CutInput = {
  profile: { kind: "step", step: "s_slot" },
  target: { kind: "body", body },
  distance: "20 mm",
};
const slotProfile: Step = {
  ...profile("s_slot", 8, 6, 4, 8),
  input: { shape: "rectangle", plane: "xz", x: "8 mm", y: "6 mm", width: "4 mm", height: "8 mm" },
};
const cut: Step = { ...plate, id: "s_cut1", name: "Slot", version: 2, input: slot };
const slotted = {
  ...EMPTY_DESIGN,
  steps: [base, plate, patch, slotProfile, cut],
};

test("reopening gets the sketch frame from its place in history, before the final face was split", async () => {
  const opened = newOpen(slotted);
  let restored: ReturnType<typeof newOpen> | undefined;
  try {
    await view(opened, 1);
    const file = await opened.pack();
    if (!file) throw new Error("Expected a package");
    restored = newOpen(file);
    await view(restored, 1);
    const current = restored.drawing.selection.models[0]?.parts?.topology;
    expect(current?.faces.filter(({ names }) => names.includes(top.face))).toHaveLength(2);
    const step = restored.shown.state.design.steps.find(({ id }) => id === patch.id);
    if (!step) throw new Error("Expected a saved face sketch");
    expect(sketchInputOf(step)).toEqual(patchInput);
    expect(restored.shown.sketchFrames).toEqual(new Map([[patch.id, topFrame(10)]]));
    const outline = restored.sketches.visible(restored.shown.state.design.steps).find(({ id }) => id === patch.id);
    expect(bounds(outline?.geometry.points, 2)).toEqual([10, 10]);
    const preview = new DrawStore();
    preview.receive(await restored.previewExtrude(1, pad));
    expect(bounds(preview.bodies[0]?.geometry.points, 2)).toEqual([10, 13]);
  } finally {
    restored?.close();
    opened.close();
  }
});

test("ambiguous or missing face names leave the last good drawing and its frame alone until the design recovers", async () => {
  const opened = newOpen(slotted);
  try {
    await view(opened, 1);
    const last = opened.drawing.bodies;
    const outline = () => opened.sketches.visible(opened.shown.state.design.steps).find(({ id }) => id === patch.id);
    const lastSketch = outline();
    expect(lastSketch).toBeDefined();
    const move = { type: "step.move", step: patch.id };
    const absent = change(patch, { ...patch.input, face: { kind: "face", face: "s_plate/side/rim" } });
    for (const [command, reason] of [
      [move, "ambiguous"],
      [absent, "missing"],
    ] as const) {
      expect(await opened.run(command)).toEqual({ ok: true, value: [] });
      await waitFor(() => expect(opened.shown.failures.get(patch.id)).toEqual({ reason, field: "input.face" }));
      const { state, view: prior, sketchFrames } = opened.shown;
      expect(prior?.number).toBe(state.number - 1);
      expect(sketchFrames).toEqual(new Map([[patch.id, topFrame(10)]]));
      expect(opened.drawing.bodies).toBe(last);
      expect(outline()).toBe(lastSketch);
      expect(await opened.previewExtrude(state.number, pad)).toBeUndefined();
      opened.undo();
      await view(opened, state.number + 1);
    }
  } finally {
    opened.close();
  }
});

test.each([
  ["s_plate/side/rim", "not-planar"],
  ["s_plate/side/right", "degenerate"],
] as const)("a named %s face that cannot define a sketch frame fails with %s", async (name, problem) => {
  const curved = problem === "not-planar";
  const cylinder: Step = {
    ...base,
    input: { shape: "circle", plane: "xy", x: "0 mm", y: "0 mm", diameter: "16 mm" },
  };
  const opened = newOpen({
    ...EMPTY_DESIGN,
    steps: [curved ? cylinder : base, plate],
  });
  try {
    await view(opened, 1);
    const input = { ...patch.input, face: { kind: "face", face: name } };
    expect(await opened.run({ ...addPatch, input })).toEqual({ ok: true, value: [patch.id] });
    await waitFor(() =>
      expect(opened.shown.failures.get(patch.id)).toEqual({ reason: "sketch-plane", field: "input.face", problem }),
    );
    expect(opened.shown.view?.number).toBe(1);
    expect(opened.shown.sketchFrames).toBeUndefined();
    const repair = await opened.prepareFaceRepair(2);
    const faces = repair?.status === "ready" ? repair.bodies[0]?.parts?.topology.faces : undefined;
    const index = faces?.findIndex(({ names }) => names.includes(top.face));
    if (index === undefined || index < 0) throw new Error("Expected an eligible top face to repair the sketch on");
    expect(await opened.replaceFace(2, { body, index })).toEqual({ ok: true, value: [] });
    await view(opened, 3);
    expect(opened.shown.sketchFrames?.get(patch.id)).toEqual(topFrame(10));
  } finally {
    opened.close();
  }
});

test.each([1, 2, 3])("a v%i origin sketch keeps its old schema when edited and packed", async (version) => {
  const legacyFields = { plane: "yz", x: "3 mm", y: "0 mm", width: "5 mm", height: "7 mm" };
  const legacy: Step = {
    ...patch,
    version,
    input: version === 1 ? legacyFields : { ...legacyFields, shape: "rectangle" },
  };
  const opened = newOpen({ ...EMPTY_DESIGN, steps: [legacy] });
  let restored: ReturnType<typeof newOpen> | undefined;
  try {
    const input = sketchInputOf(legacy);
    if (!input) throw new Error("Expected a legacy sketch");
    expect(await opened.run(change(legacy, writeSketchInput({ ...input, x: "2 cm" }, legacy)))).toEqual({
      ok: true,
      value: [],
    });
    const file = await opened.pack();
    if (!file) throw new Error("Expected a package");
    restored = newOpen(file);
    await view(restored, 1, []);
    expect(restored.shown.state.design.steps[0]).toEqual({ ...legacy, input: { ...legacy.input, x: "2 cm" } });
  } finally {
    restored?.close();
    opened.close();
  }
});
