import { beforeEach, expect, test } from "bun:test";
import type { Mesh } from "@prism3d/shared/cad/result";
import { isRecord } from "@prism3d/shared/cad/shape";
import { waitFor } from "@testing-library/dom";
import { OtherEngine } from "../../build/__tests__/steps";
import { extrudeInputOf, extrusionInputOf } from "../../build/extrude";
import type { Failure } from "../../build/failure";
import { freshStorage } from "../../drafts/__tests__/fresh";
import { type Body, EngineFailure } from "../../engine/engine";
import { readPackage, writePackage } from "../../package/package";
import { STEP_TYPES } from "../../step-types";
import { type CutPreview, readCutPreview } from "../cut-preview";
import type { OpenDesign } from "../open-design";
import { body, cut, designWith, newOpen, plate, profile, view } from "./cut-fixture";
import { LocalWorker } from "./workers";

beforeEach(freshStorage);

const outline = profile("s_outline", 10, 5, 10, 5);
const input = cut().input;
const savedCut = { ...plate, id: "s_cutout", version: 2, input };
const unavailable: CutPreview = { status: "refused", reason: "unavailable" };

test("only a self-contained cut packet with the target and removed solids can be shown", () => {
  expect(readCutPreview({ status: "ready", drawing: { type: "drawn", status: "ready", bodies: [] } })).toEqual(
    unavailable,
  );
  expect(readCutPreview({ status: "refused", reason: "other-target" })).toEqual(unavailable);
  expect(
    readCutPreview({ status: "ready", drawing: { type: "drawn", status: "ready", bodies: [{ id: "s_other/1" }] } }),
  ).toEqual(unavailable);
});

async function packed(open: OpenDesign) {
  const file = await open.pack();
  if (!file) throw new Error("Expected a native package");
  return file;
}

function meshes(preview: CutPreview | undefined) {
  if (preview?.status !== "ready" || preview.drawing.status !== "ready") throw new Error("Expected a preview drawing");
  return preview.drawing.bodies.map(({ id, mesh, parts }) => {
    if (!mesh) throw new Error("Expected a self-contained mesh");
    expect(parts).toBeUndefined();
    return { id, mesh };
  });
}

/** Volume of a closed triangle mesh from its signed tetrahedra with the origin. */
function meshVolume({ points, triangles }: Mesh) {
  const point = (at: number) => {
    const start = (triangles[at] ?? Number.NaN) * 3;
    return [points[start] ?? NaN, points[start + 1] ?? NaN, points[start + 2] ?? NaN] as const;
  };
  let sum = 0;
  for (let at = 0; at < triangles.length; at += 3) {
    const [ax, ay, az] = point(at);
    const [bx, by, bz] = point(at + 1);
    const [cx, cy, cz] = point(at + 2);
    sum += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  }
  return Math.abs(sum / 6);
}

const onTop = { ...outline, version: 3, input: { ...outline.input, face: { kind: "face", face: "s_plate/end" } } };
const onBottom = {
  ...onTop,
  input: { ...outline.input, y: "-10 mm", face: { kind: "face", face: "s_plate/start" } },
};

test.each([
  ["top", onTop],
  ["bottom", onBottom],
] as const)("a reverse cut previews and removes the requested depth from the %s face", async (_face, tool) => {
  const open = newOpen(designWith(tool));
  try {
    await view(open, 1);
    const command = cut("4 mm");
    const forward = { ...command.input, reverse: false };
    const reverse = { ...command.input, reverse: true };
    expect(await open.previewCut(1, forward)).toEqual({ status: "refused", reason: "no-material" });
    const preview = meshes(await open.previewCut(1, reverse));
    expect(preview.map(({ mesh }) => meshVolume(mesh))).toEqual([expect.closeTo(6000, 6), expect.closeTo(200, 6)]);
    expect(await open.run({ ...command, input: reverse })).toEqual({ ok: true, value: [savedCut.id] });
    await view(open, 2);
    expect(await open.measure(2, [{ body, kind: "body", index: 0 }])).toMatchObject({
      kind: "body",
      volumeMm3: expect.closeTo(5800, 6),
    });
    expect(open.shown.state.design.steps[3]).toMatchObject({ version: 4, input: reverse });
  } finally {
    open.close();
  }
});

test.each(["0 mm", "-4 mm"])("a reverse cut still rejects a distance of %s", async (distance) => {
  const open = newOpen(designWith(onTop));
  try {
    await view(open, 1);
    const command = cut(distance);
    const reverse = { ...command.input, reverse: true };
    expect(await open.previewCut(1, reverse)).toEqual(unavailable);
    expect(await open.run({ ...command, input: reverse })).toEqual({ ok: true, value: [command.id] });
    await waitFor(() => expect(open.shown.failures.get(command.id)).toEqual({ reason: "impossible", items: [] }));
    expect(open.shown.view?.number).toBe(1);
  } finally {
    open.close();
  }
});

test("through all reevaluates the supporting solid before the cut, not a saved depth", async () => {
  const open = newOpen(designWith(onTop));
  const command = cut();
  const { profile, target } = command.input;
  const through = { profile, target, reverse: true, end: "through" } as const;
  let copy: OpenDesign | undefined;
  try {
    await view(open, 1);
    expect(await open.previewCut(1, { profile, target, end: "through" })).toEqual({
      status: "refused",
      reason: "no-material",
    });
    const preview = meshes(await open.previewCut(1, through));
    expect(preview.map(({ mesh }) => meshVolume(mesh))).toEqual([expect.closeTo(6000, 6), expect.closeTo(500, 6)]);
    expect(await open.run({ ...command, input: through })).toEqual({ ok: true, value: [command.id] });
    await view(open, 2);
    expect(await open.measure(2, [{ body, kind: "body", index: 0 }])).toMatchObject({
      kind: "body",
      volumeMm3: expect.closeTo(5500, 6),
    });
    expect(
      await open.run({ type: "step.change", step: plate.id, input: { ...plate.input, distance: "22 mm" } }),
    ).toEqual({
      ok: true,
      value: [],
    });
    await view(open, 3);
    expect(open.shown.state.design.steps[3]).toMatchObject({ version: 4, input: through });
    const restored = meshes(await open.previewCut(3, through, command.id));
    expect(restored.map(({ mesh }) => meshVolume(mesh))).toEqual([expect.closeTo(13200, 6), expect.closeTo(1100, 6)]);
    expect(await open.measure(3, [{ body, kind: "body", index: 0 }])).toMatchObject({
      kind: "body",
      volumeMm3: expect.closeTo(12100, 6),
    });
    const saved = await readPackage(await packed(open), STEP_TYPES);
    if (saved.status !== "ready") throw new Error(saved.status);
    const sourceOnly = await writePackage({ design: saved.design, files: saved.files });
    if (!sourceOnly) throw new Error("Missing source-only package");
    copy = newOpen(sourceOnly);
    await view(copy, 1);
    expect(copy.shown.state.design.steps[3]?.input).toEqual(through);
    expect(await copy.measure(1, [{ body, kind: "body", index: 0 }])).toMatchObject({
      kind: "body",
      volumeMm3: expect.closeTo(12100, 6),
    });
    const short = { profile, target, reverse: true, distance: "5 mm" } as const;
    const edited = meshes(await copy.previewCut(1, short, command.id));
    expect(edited.map(({ mesh }) => meshVolume(mesh))).toEqual([expect.closeTo(13200, 6), expect.closeTo(250, 6)]);
    expect(await copy.run({ type: "step.change", step: command.id, input: short })).toEqual({ ok: true, value: [] });
    await view(copy, 2);
    expect(copy.shown.state.design.steps[3]?.input).toEqual(short);
    expect(await copy.measure(2, [{ body, kind: "body", index: 0 }])).toMatchObject({
      kind: "body",
      volumeMm3: expect.closeTo(12950, 6),
    });
  } finally {
    copy?.close();
    open.close();
  }
});

test("preview draws the explicitly targeted uncut solid, then only the volume that overlaps it", async () => {
  const source = designWith(profile("s_outline", 25, 4, 10, 5));
  source.steps.push({ ...plate, id: "s_preview", input: { ...plate.input, distance: "5 mm" } });
  const engine = new OtherEngine();
  const open = newOpen(source, engine);
  try {
    await view(open, 1, [body, "s_preview/1"]);
    const shown = open.shown;
    const drawing = open.drawing.bodies;
    const before = await readPackage(await packed(open), STEP_TYPES);
    const selected = cut("12 mm", "s_preview/1").input;
    const preview = meshes(await open.previewCut(1, selected));
    expect(preview.map(({ id }) => id)).toEqual(["s_preview1/1", "s_preview1/2"]);
    expect(preview.map(({ mesh }) => meshVolume(mesh))).toEqual([expect.closeTo(3000, 6), expect.closeTo(125, 6)]);
    expect(meshes(await open.previewCut(1, selected))).toEqual(preview);
    expect(engine.held).toBe(2);
    expect(open.shown).toBe(shown);
    expect(open.drawing.bodies).toBe(drawing);
    expect(await readPackage(await packed(open), STEP_TYPES)).toEqual(before);
  } finally {
    open.close();
  }
});

test("a connected remainder can preview more than one removed solid", async () => {
  const source = designWith(profile("s_outline", 12, 2, 6, 16));
  source.steps.push(savedCut, profile("s_slot", 0, 7, 30, 5));
  const engine = new OtherEngine();
  const open = newOpen(source, engine);
  try {
    await view(open, 1);
    const result = await open.previewCut(1, { ...input, profile: { kind: "step", step: "s_slot" }, distance: "3 mm" });
    expect(meshes(result).map(({ mesh }) => meshVolume(mesh))).toEqual([
      expect.closeTo(5040, 6),
      expect.closeTo(180, 6),
      expect.closeTo(180, 6),
    ]);
    expect(engine.held).toBe(2);
  } finally {
    open.close();
  }
});

test.each([
  ["split", profile("s_outline", 12, -5, 6, 30)],
  ["empty", profile("s_outline", -5, -5, 40, 30)],
  ["no-material", profile("s_outline", 30, 0, 5, 20)],
] as const)("a refused %s preview does not commit or retain any cut solids", async (reason, tool) => {
  const engine = new OtherEngine();
  const open = newOpen(designWith(tool), engine);
  try {
    await view(open, 1);
    const shown = open.shown;
    const drawing = open.drawing.bodies;
    expect(await open.previewCut(1, input)).toEqual({ status: "refused", reason });
    expect(open.shown).toBe(shown);
    expect(open.drawing.bodies).toBe(drawing);
    expect(engine.held).toBe(1);
  } finally {
    open.close();
  }
});

test.each([
  [2, outline, input],
  [3, onTop, { ...input, reverse: true }],
] as const)(
  "reopening a v%i cut previews edits against its pre-cut geometry and preserves its schema",
  async (version, tool, savedInput) => {
    const source = designWith(tool);
    source.steps.push({ ...savedCut, version, input: savedInput });
    const open = newOpen(source);
    let reopened: OpenDesign | undefined;
    try {
      await view(open, 1);
      reopened = newOpen(await packed(open));
      await view(reopened, 1);
      const saved = reopened.shown.state.design.steps.find(({ id }) => id === savedCut.id);
      if (!saved) throw new Error("Expected the saved Cut step");
      expect(extrusionInputOf(saved)).toEqual(savedInput);
      expect(extrudeInputOf(saved)).toBeUndefined();
      expect(await reopened.previewCut(1, savedInput)).toEqual({ status: "refused", reason: "no-material" });
      const edit = { ...savedInput, distance: "4 mm" };
      const edited = await reopened.previewCut(1, edit, saved.id);
      expect(meshes(edited).map(({ mesh }) => meshVolume(mesh))).toEqual([
        expect.closeTo(6000, 6),
        expect.closeTo(200, 6),
      ]);
      expect(await reopened.run({ type: "step.change", step: saved.id, input: edit })).toEqual({ ok: true, value: [] });
      await view(reopened, 2);
      expect(reopened.shown.state.design.steps[3]).toMatchObject({ version, input: edit });
      expect(await reopened.measure(2, [{ body, kind: "body", index: 0 }])).toMatchObject({
        kind: "body",
        volumeMm3: expect.closeTo(5800, 6),
      });
    } finally {
      reopened?.close();
      open.close();
    }
  },
);

test("a v2 cut refuses a direction flag both in preview and in the edit command", async () => {
  const source = designWith(outline);
  source.steps.push(savedCut);
  const open = newOpen(source);
  try {
    await view(open, 1);
    const edit = { ...input, distance: "4 mm", reverse: false };
    expect(await open.previewCut(1, edit, savedCut.id)).toEqual(unavailable);
    expect(await open.run({ type: "step.change", step: savedCut.id, input: edit })).toEqual({
      ok: false,
      refusal: { code: "invalid", field: "input.reverse" },
    });
  } finally {
    open.close();
  }
});

test("reopening a cut never substitutes a different step, an available sketch, or an overlapping target", async () => {
  const source = designWith(outline);
  source.steps.push({ ...plate, id: "s_twin" }, savedCut, profile("s_later", 10, 5, 10, 5));
  const open = newOpen(source);
  try {
    await view(open, 1, [body, "s_twin/1"]);
    expect(await open.previewCut(1, input, plate.id)).toEqual(unavailable);
    expect(await open.previewCut(1, cut("4 mm", "s_twin/1").input, savedCut.id)).toEqual(unavailable);
    for (const step of ["s_base", "s_later"]) {
      expect(await open.previewCut(1, { ...input, profile: { kind: "step", step } }, savedCut.id)).toEqual(unavailable);
    }
    expect(await open.previewCut(1, cut("4 mm", "s_plate/2").input)).toEqual(unavailable);
  } finally {
    open.close();
  }
});

test("undo after a failed rebuild restores the shown cut's original input", async () => {
  const source = designWith(outline);
  source.steps.push(savedCut);
  const open = newOpen(source);
  try {
    await view(open, 1);
    await open.run({ type: "step.change", step: plate.id, input: { ...plate.input, distance: "0 mm" } });
    await waitFor(() => expect(open.shown.failures.get(plate.id)).toEqual({ reason: "impossible", items: [] }));
    expect(await open.previewCut(1, input, savedCut.id)).toBeUndefined();
    expect(await open.previewCut(2, input, savedCut.id)).toEqual(unavailable);
    open.undo();
    await view(open, 3);
    const preview = await open.previewCut(3, input, savedCut.id);
    expect(meshes(preview).map(({ mesh }) => meshVolume(mesh))).toEqual([
      expect.closeTo(6000, 6),
      expect.closeTo(500, 6),
    ]);
  } finally {
    open.close();
  }
});

test("a saved failed cut previews from the current build prefix, not the older packed result", async () => {
  const open = newOpen(designWith(profile("s_outline", -5, -5, 40, 30)));
  const empty: Failure = { reason: "cut", outcome: "empty" };
  let reopened: OpenDesign | undefined;
  try {
    await view(open, 1);
    await open.run(cut());
    await waitFor(() => expect(open.shown.failures.get(savedCut.id)).toEqual(empty));
    await open.run({ type: "step.change", step: plate.id, input: { ...plate.input, distance: "8 mm" } });
    const copy = newOpen(await packed(open));
    reopened = copy;
    await waitFor(() => expect(copy.shown.failures.get(savedCut.id)).toEqual(empty));
    expect(copy.shown.view?.number).toBe(0);
    const shown = copy.shown;
    const edited = await copy.previewCut(1, { ...input, distance: "4 mm" }, savedCut.id);
    expect(meshes(edited).map(({ mesh }) => meshVolume(mesh))).toEqual([
      expect.closeTo(4800, 6),
      expect.closeTo(2400, 6),
    ]);
    expect(copy.shown).toBe(shown);
  } finally {
    reopened?.close();
    open.close();
  }
});

function holdReply(worker: LocalWorker) {
  const held = Promise.withResolvers<() => void>();
  function delay(event: Event) {
    if (!(event instanceof MessageEvent)) return;
    const data: unknown = event.data;
    if (!isRecord(data) || data["type"] !== "cut-preview-drawn") return;
    event.stopImmediatePropagation();
    worker.removeEventListener("message", delay);
    held.resolve(() => worker.dispatchEvent(new MessageEvent("message", { data })));
  }
  worker.addEventListener("message", delay);
  return held.promise;
}

test.each(["new state", "new preview", "close", "worker failure"])(
  "a reply held across %s is discarded",
  async (next) => {
    const engine = new OtherEngine();
    const worker = new LocalWorker({ start: async () => engine });
    const reply = holdReply(worker);
    const open = newOpen(designWith(outline), engine, worker);
    try {
      await view(open, 1);
      const pending = open.previewCut(1, input);
      const deliver = await reply;
      expect(engine.held).toBe(1); // Nothing owned by the reply is still in the engine.
      if (next === "close") open.close();
      if (next === "worker failure") worker.break();
      if (next === "new state") {
        await open.run({ type: "step.change", step: plate.id, input: { ...plate.input, distance: "8 mm" } });
        await view(open, 2);
      }
      if (next === "new preview") {
        const updated = await open.previewCut(1, { ...input, distance: "2 mm" });
        expect(meshes(updated).map(({ mesh }) => meshVolume(mesh))).toEqual([
          expect.closeTo(6000, 6),
          expect.closeTo(100, 6),
        ]);
      }
      deliver();
      expect(await pending).toBeUndefined();
    } finally {
      open.close();
    }
  },
);

test("a failed draw releases the tool, difference and intersection and permits another preview", async () => {
  class DrawFault extends OtherEngine {
    refuse = false;
    override draw(solid: Body, tolerance: number) {
      if (this.refuse) throw new EngineFailure("impossible");
      return super.draw(solid, tolerance);
    }
  }
  const engine = new DrawFault();
  const open = newOpen(designWith(outline), engine);
  try {
    await view(open, 1);
    engine.refuse = true;
    expect(await open.previewCut(1, input)).toEqual(unavailable);
    expect(engine.held).toBe(1);
    engine.refuse = false;
    expect(meshes(await open.previewCut(1, input)).map(({ mesh }) => meshVolume(mesh))).toEqual([
      expect.closeTo(6000, 6),
      expect.closeTo(500, 6),
    ]);
  } finally {
    open.close();
  }
});
