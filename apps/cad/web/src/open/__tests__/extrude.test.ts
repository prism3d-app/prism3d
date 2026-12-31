import { beforeEach, expect, test } from "bun:test";
import { isRecord } from "@prism3d/shared/cad/shape";
import { waitFor } from "@testing-library/dom";
import { OtherEngine } from "../../build/__tests__/steps";
import { type ExtrudeInput, extrudeInputOf } from "../../build/extrude";
import { type Design, EMPTY_DESIGN, type Step } from "../../design/design";
import { freshStorage } from "../../drafts/__tests__/fresh";
import { engine } from "../../engine/__tests__/model";
import { EngineFailure } from "../../engine/engine";
import { readPackage } from "../../package/package";
import { STEP_TYPES } from "../../step-types";
import { type Drawn, DrawStore } from "../drawing";
import { OpenDesign } from "../open-design";
import { LocalWorker } from "./workers";

beforeEach(freshStorage);

const PROFILE: Step = {
  id: "s_base",
  type: "sketch",
  version: 2,
  name: "Rectangle",
  enabled: true,
  madeBy: "person",
  input: { shape: "rectangle", plane: "xy", x: "0 mm", y: "0 mm", width: "20 mm", height: "10 mm" },
};
const INPUT: ExtrudeInput = { profile: { kind: "step", step: "s_base" }, distance: "lift * 2" };
const SOLID: Step = {
  id: "s_preview",
  type: "extrude",
  version: 1,
  name: "Solid",
  enabled: true,
  madeBy: "person",
  input: { ...INPUT, distance: "4 mm" },
};
const DESIGN: Design = {
  ...EMPTY_DESIGN,
  parameters: [{ id: "p_lift", name: "lift", kind: "length", value: "3 mm", note: "" }],
  steps: [PROFILE, SOLID],
};

const local = () => new LocalWorker({ start: async () => engine });
const open = (worker = local()) => new OpenDesign("Bracket", DESIGN, { profile: "maker" }, () => worker);
const add = { type: "step.add", step: "extrude", id: "s_more", name: "Another solid", input: INPUT };
const change = (distance: string) => ({ type: "step.change", step: SOLID.id, input: { ...INPUT, distance } });
const view = (opened: OpenDesign, number: number, bodies: readonly string[]) =>
  waitFor(() => expect(opened.shown.view).toEqual({ number, bodies }));

async function contents(opened: OpenDesign) {
  const file = await opened.pack();
  if (!file) throw new Error("Expected a package");
  const read = await readPackage(file, STEP_TYPES);
  if (read.status !== "ready") throw new Error(read.status);
  return read;
}

function preview(packet: Drawn | undefined) {
  const drawing = new DrawStore();
  drawing.receive(packet);
  expect(drawing.status).toBe("ready");
  expect(drawing.bodies.map(({ id }) => String(id))).toEqual(["s_preview1/1"]);
  const [body] = drawing.bodies;
  if (!body) throw new Error("Expected a preview body");
  return body.geometry.points.filter((_, at) => at % 3 === 2);
}

test("extruding an already used sketch creates a separate body that undo and redo remove and restore", async () => {
  const opened = open();
  try {
    await view(opened, 1, ["s_preview/1"]);
    expect(await opened.run(add)).toEqual({ ok: true, value: ["s_more"] });
    await view(opened, 2, ["s_preview/1", "s_more/1"]);
    opened.undo();
    await view(opened, 3, ["s_preview/1"]);
    expect(opened.shown.state.design.steps.map(({ id }) => id)).toEqual(["s_base", "s_preview"]);
    opened.redo();
    await view(opened, 4, ["s_preview/1", "s_more/1"]);
  } finally {
    opened.close();
  }
});

test.each(["0 mm", "-3 mm"])(
  "an impossible distance (%s) keeps the last solid until the edit is repaired",
  async (distance) => {
    const opened = open();
    try {
      await view(opened, 1, ["s_preview/1"]);
      const drawing = opened.drawing.bodies;
      expect(await opened.run(change(distance))).toEqual({ ok: true, value: [] });
      await waitFor(() => expect(opened.shown.failures.get(SOLID.id)).toEqual({ reason: "impossible", items: [] }));
      expect(opened.shown.view).toEqual({ number: 1, bodies: ["s_preview/1"] });
      expect(opened.drawing.bodies).toBe(drawing);
      expect(await opened.run(change("lift * 3"))).toEqual({ ok: true, value: [] });
      await view(opened, 3, ["s_preview/1"]);
      const measured = await opened.measure(3, [{ body: "s_preview/1", kind: "body", index: 0 }]);
      if (measured?.kind !== "body") throw new Error("Expected a repaired solid");
      expect(measured.sizeMm[2]).toBeCloseTo(9, 6);
      expect(opened.shown.failures.size).toBe(0);
    } finally {
      opened.close();
    }
  },
);

test("a unitless distance is refused without adding an undo entry", async () => {
  const opened = open();
  try {
    await view(opened, 1, ["s_preview/1"]);
    expect(await opened.run({ ...add, input: { ...INPUT, distance: "5" } })).toEqual({
      ok: false,
      refusal: { code: "formula", field: "input.distance", reason: "kind", at: 0 },
    });
    expect(opened.shown.canUndo).toBe(false);
  } finally {
    opened.close();
  }
});

test("a non-sketch step cannot supply the extrusion profile", async () => {
  const opened = open();
  try {
    await view(opened, 1, ["s_preview/1"]);
    expect(await opened.run({ ...add, input: { ...INPUT, profile: { kind: "step", step: SOLID.id } } })).toEqual({
      ok: true,
      value: ["s_more"],
    });
    await waitFor(() =>
      expect(opened.shown.failures.get(add.id)).toEqual({ reason: "missing", field: "input.profile" }),
    );
    expect(opened.shown.view).toEqual({ number: 1, bodies: ["s_preview/1"] });
  } finally {
    opened.close();
  }
});

test("preview draws only the candidate and does not change history, shown bodies, or the packed model", async () => {
  const opened = open();
  try {
    await view(opened, 1, ["s_preview/1"]);
    const before = await contents(opened);
    const shown = opened.shown;
    const bodies = opened.drawing.bodies;
    const zs = preview(await opened.previewExtrude(1, INPUT));
    expect([Math.min(...zs), Math.max(...zs)]).toEqual([0, 6]);
    const next = preview(await opened.previewExtrude(1, { ...INPUT, distance: "8 mm" }));
    expect([Math.min(...next), Math.max(...next)]).toEqual([0, 8]);
    expect(opened.shown).toBe(shown);
    expect(opened.drawing.bodies).toBe(bodies);
    expect(await contents(opened)).toEqual(before);
  } finally {
    opened.close();
  }
});

test("preview refuses invalid input and never uses the previous view's sketch in place of a failed one", async () => {
  const opened = open();
  try {
    await view(opened, 1, ["s_preview/1"]);
    expect(await opened.previewExtrude(1, { ...INPUT, distance: "8" })).toBeUndefined();
    expect(await opened.previewExtrude(1, { ...INPUT, distance: "-2 mm" })).toBeUndefined();
    expect(await opened.previewExtrude(1, { ...INPUT, profile: { kind: "step", step: "s_gone" } })).toBeUndefined();
    await opened.run({ type: "step.change", step: PROFILE.id, input: { ...PROFILE.input, width: "0 mm" } });
    await waitFor(() => expect(opened.shown.failures.get(SOLID.id)).toEqual({ reason: "source", step: "s_base" }));
    expect(await opened.previewExtrude(1, INPUT)).toBeUndefined();
    expect(await opened.previewExtrude(2, INPUT)).toBeUndefined();
    opened.undo();
    await view(opened, 3, ["s_preview/1"]);
    expect(Math.max(...preview(await opened.previewExtrude(3, INPUT)))).toBe(6);
  } finally {
    opened.close();
  }
});

test("a preview that arrives after another design state opens is discarded", async () => {
  const worker = local();
  const held = Promise.withResolvers<() => void>();
  const delay = (event: Event) => {
    if (!(event instanceof MessageEvent)) return;
    const data: unknown = event.data;
    if (!isRecord(data) || data["type"] !== "solid-preview-drawn") return;
    event.stopImmediatePropagation();
    worker.removeEventListener("message", delay);
    held.resolve(() => worker.dispatchEvent(new MessageEvent("message", { data })));
  };
  worker.addEventListener("message", delay);
  const opened = open(worker);
  try {
    await view(opened, 1, ["s_preview/1"]);
    const old = opened.previewExtrude(1, INPUT);
    const deliver = await held.promise;
    await opened.run(change("10 mm"));
    await view(opened, 2, ["s_preview/1"]);
    deliver();
    expect(await old).toBeUndefined();
    expect(Math.max(...preview(await opened.previewExtrude(2, INPUT)))).toBe(6);
  } finally {
    opened.close();
  }
});

test("closing a design drops its pending preview", async () => {
  const opened = open();
  await view(opened, 1, ["s_preview/1"]);
  const requested = opened.previewExtrude(1, INPUT);
  opened.close();
  expect(await requested).toBeUndefined();
});

test("a preview engine that runs out of memory leaves the committed design intact and can be restarted", async () => {
  let outOfMemory = true;
  const worker = new LocalWorker({
    start: async () =>
      new OtherEngine((step) => {
        if (step !== "s_preview1" || !outOfMemory) return;
        outOfMemory = false;
        throw new EngineFailure("memory");
      }),
  });
  const opened = open(worker);
  try {
    await view(opened, 1, ["s_preview/1"]);
    const drawing = opened.drawing.bodies;
    expect(await opened.previewExtrude(1, INPUT)).toBeUndefined();
    expect(opened.shown).toMatchObject({ stopped: "memory", state: { number: 1, design: DESIGN }, canUndo: false });
    expect(opened.drawing.bodies).toBe(drawing);
    opened.retry();
    await waitFor(() => expect(opened.shown).toMatchObject({ stopped: undefined, isBuilding: false }));
    expect(Math.max(...preview(await opened.previewExtrude(1, INPUT)))).toBe(6);
  } finally {
    opened.close();
  }
});

test("the extrusion reader accepts only its own version and fields", () => {
  expect(extrudeInputOf(SOLID)).toEqual({ ...INPUT, distance: "4 mm" });
  expect(extrudeInputOf({ ...SOLID, version: 2 })).toEqual({ ...INPUT, distance: "4 mm" });
  expect(extrudeInputOf({ ...SOLID, version: 3 })).toEqual({ ...INPUT, distance: "4 mm" });
  expect(extrudeInputOf({ ...SOLID, version: 4 })).toEqual({ ...INPUT, distance: "4 mm" });
  expect(extrudeInputOf({ ...SOLID, version: 5 })).toEqual({ ...INPUT, distance: "4 mm" });
  expect(extrudeInputOf({ ...SOLID, version: 6 })).toEqual({ ...INPUT, distance: "4 mm" });
  expect(extrudeInputOf({ ...SOLID, version: 7 })).toBeUndefined();
  expect(extrudeInputOf({ ...SOLID, input: { ...SOLID.input, cut: true } })).toBeUndefined();
  expect(
    extrudeInputOf({ ...SOLID, version: 2, input: { ...SOLID.input, target: { kind: "body", body: "s_base/1" } } }),
  ).toBeUndefined();
});
