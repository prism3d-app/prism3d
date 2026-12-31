import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import { type ExtrudeInput, extrudeInputOf } from "../../build/extrude";
import { type Design, EMPTY_DESIGN, type Step } from "../../design/design";
import { readStepInput } from "../../design/step-types";
import { freshStorage } from "../../drafts/__tests__/fresh";
import { engine } from "../../engine/__tests__/model";
import { sketchStep } from "../../sketch/path-steps";
import type { SketchInput } from "../../sketch/sketch";
import { OpenDesign } from "../open-design";
import { view } from "./cut-fixture";
import { LocalWorker } from "./workers";

beforeEach(freshStorage);

const ID = "s_base";
const DESIGN: Design = {
  ...EMPTY_DESIGN,
  parameters: [{ id: "p_wide", name: "side", kind: "length", value: "2 cm", note: "" }],
};
const INPUT = { shape: "rectangle", plane: "xz", x: "-3 mm", y: "1 in", width: "side * 2", height: "8 mm" };
const CIRCLE = { shape: "circle", plane: "yz", x: "2 mm", y: "1 in", diameter: "side" };

const open = (source: Design | Blob = DESIGN) =>
  new OpenDesign("Bracket", source, { profile: "maker" }, () => new LocalWorker({ start: async () => engine }));

const add = (width = INPUT.width) => ({
  type: "step.add",
  step: "sketch",
  id: ID,
  name: "Rectangle",
  input: { ...INPUT, width },
});

test("the worker saves and reopens a rectangle's formula sources without creating a body", async () => {
  const opened = open();
  let reopened: OpenDesign | undefined;
  try {
    expect(await opened.run(add())).toEqual({ ok: true, value: [ID] });
    const packed = await opened.pack();
    if (!packed) throw new Error("Expected a packed design");
    const reading = open(packed);
    reopened = reading;
    expect(await reading.opened).toBeUndefined();
    await waitFor(() =>
      expect(reading.shown).toMatchObject({
        isBuilding: false,
        failures: new Map(),
        view: { number: 1, bodies: [] },
        state: {
          design: {
            steps: [{ id: ID, type: "sketch", version: 16, name: "Rectangle", enabled: true, input: INPUT }],
          },
        },
      }),
    );
    expect(reading.shown.unavailable).toBeUndefined();
  } finally {
    reopened?.close();
    opened.close();
  }
});

test("the worker refuses a unitless width but keeps an impossible rectangle until its size is repaired", async () => {
  const opened = open();
  try {
    expect(await opened.run(add("4"))).toMatchObject({
      ok: false,
      refusal: { code: "formula", field: "input.width", reason: "kind" },
    });
    expect(opened.shown.state.design.steps).toEqual([]);
    expect(await opened.run(add("0 mm"))).toEqual({ ok: true, value: [ID] });
    await waitFor(() => expect(opened.shown.failures.get(ID)).toEqual({ reason: "impossible", items: [] }));
    expect(opened.shown.state.design.steps[0]?.input["width"]).toBe("0 mm");
    expect(await opened.run({ type: "step.change", step: ID, input: INPUT })).toMatchObject({ ok: true });
    await waitFor(() => expect(opened.shown.view).toEqual({ number: 3, bodies: [] }));
    expect(opened.shown.failures.size).toBe(0);
  } finally {
    opened.close();
  }
});

const EXTRUDE: ExtrudeInput = { profile: { kind: "step", step: ID }, distance: "side / 4" };
const raise = {
  type: "step.add",
  step: "extrude",
  id: "s_solid",
  name: "Solid",
  input: EXTRUDE,
};

const anchored = {
  shape: "rectangle",
  plane: "xz",
  x: "0 mm",
  y: "0 mm",
  width: " side * 2 ",
  height: "side / 2",
  driving: "both",
  anchor: "origin",
} satisfies SketchInput;

test("anchoring an older rectangle requires an explicit upgrade and undoes and redoes as one edit", async () => {
  const old: Step = {
    id: ID,
    type: "sketch",
    name: "Rectangle",
    version: 12,
    enabled: true,
    madeBy: "person",
    input: INPUT,
  };
  const opened = open({ ...DESIGN, steps: [old] });
  try {
    await opened.opened;
    const change = { type: "step.change", step: ID, input: anchored };
    expect(await opened.run(change)).toEqual({ ok: false, refusal: { code: "invalid", field: "input.driving" } });
    expect(await opened.run({ ...change, version: 13, input: { ...anchored, y: "side - 2 cm" } })).toEqual({
      ok: false,
      refusal: { code: "invalid", field: "input.y" },
    });
    expect(opened.shown.state.design.steps).toEqual([old]);
    expect(await opened.run({ ...change, version: 13 })).toEqual({ ok: true, value: [] });
    const upgraded = { ...old, version: 13, input: anchored };
    expect(opened.shown.state.design.steps).toEqual([upgraded]);
    opened.undo();
    await waitFor(() => expect(opened.shown.state.design.steps).toEqual([old]));
    opened.redo();
    await waitFor(() => expect(opened.shown.state.design.steps).toEqual([upgraded]));
  } finally {
    opened.close();
  }
});

test("a reopened anchored rectangle rebuilds both driving formulas from the origin when a parameter changes", async () => {
  const opened = open();
  let copy: OpenDesign | undefined;
  try {
    expect(await opened.run({ ...add(), input: anchored })).toEqual({ ok: true, value: [ID] });
    expect(await opened.run(raise)).toEqual({ ok: true, value: ["s_solid"] });
    const file = await opened.pack();
    if (!file) throw new Error("Expected a packed design");
    copy = open(file);
    await view(copy, 1, ["s_solid/1"]);
    expect(copy.shown.state.design.steps[0]?.input).toEqual(anchored);
    expect(await copy.run({ type: "parameter.change", parameter: "p_wide", value: "24 mm" })).toEqual({
      ok: true,
      value: [],
    });
    await view(copy, 2, ["s_solid/1"]);
    expect(copy.shown.state.design.steps[0]?.input).toEqual(anchored);
    const points = copy.drawing.bodies[0]?.geometry.points ?? [];
    const extent = (axis: number) => {
      const values = points.filter((_, index) => index % 3 === axis);
      return [Math.min(...values), Math.max(...values)];
    };
    expect(extent(0)).toEqual([0, 48]);
    expect(extent(2)).toEqual([0, 12]);
  } finally {
    copy?.close();
    opened.close();
  }
});

test("a later step extrudes the worker's resolved rectangle in its plane's positive normal direction", async () => {
  const opened = open();
  try {
    expect(await opened.run(add())).toEqual({ ok: true, value: [ID] });
    expect(await opened.run(raise)).toEqual({ ok: true, value: ["s_solid"] });
    await waitFor(() => expect(opened.shown.view).toEqual({ number: 3, bodies: ["s_solid/1"] }));
    const measured = await opened.measure(3, [{ body: "s_solid/1", kind: "body", index: 0 }]);
    if (measured?.kind !== "body") throw new Error("Expected a solid measurement");
    expect(measured.sizeMm[0]).toBeCloseTo(40, 6);
    expect(measured.sizeMm[1]).toBeCloseTo(5, 6);
    expect(measured.sizeMm[2]).toBeCloseTo(8, 6);
    const ys = opened.drawing.bodies[0]?.geometry.points.filter((_, at) => at % 3 === 1) ?? [];
    expect([Math.min(...ys), Math.max(...ys)]).toEqual([-5, 0]);
  } finally {
    opened.close();
  }
});

test("a reopened extrusion retains both formula inputs and rebuilds a true circular body", async () => {
  const opened = open();
  let restored: OpenDesign | undefined;
  try {
    expect(await opened.run({ ...add(), name: "Circle", input: CIRCLE })).toEqual({ ok: true, value: [ID] });
    expect(await opened.run(raise)).toEqual({ ok: true, value: ["s_solid"] });
    const file = await opened.pack();
    if (!file) throw new Error("Expected a package");
    const reading = open(file);
    restored = reading;
    expect(await reading.opened).toBeUndefined();
    await waitFor(() =>
      expect(reading.shown).toMatchObject({
        isBuilding: false,
        view: { number: 1, bodies: ["s_solid/1"] },
        failures: new Map(),
      }),
    );
    const [sketch, extrude] = reading.shown.state.design.steps;
    expect(sketch).toMatchObject({ version: 16, input: CIRCLE });
    if (!extrude) throw new Error("Expected a saved extrusion");
    expect(extrude).toMatchObject({ id: "s_solid", type: "extrude", version: 6 });
    expect(extrudeInputOf(extrude)).toEqual(EXTRUDE);
    const measured = await reading.measure(1, [{ body: "s_solid/1", kind: "body", index: 0 }]);
    if (measured?.kind !== "body") throw new Error("Expected a body");
    expect(measured.sizeMm[0]).toBeCloseTo(5, 6);
    expect(measured.sizeMm[1]).toBeCloseTo(20, 6);
    expect(measured.volumeMm3).toBeCloseTo(Math.PI * 100 * 5, 5);
  } finally {
    restored?.close();
    opened.close();
  }
});

test("the sketch schema rejects sizes from the wrong shape and requires the size for the chosen shape", () => {
  expect(readStepInput(sketchStep, { ...CIRCLE, width: "8 mm" })).toEqual({ ok: false, field: "input.width" });
  expect(readStepInput(sketchStep, { ...CIRCLE, diameter: undefined })).toEqual({ ok: false, field: "input.diameter" });
  expect(readStepInput(sketchStep, { ...INPUT, height: undefined })).toEqual({ ok: false, field: "input.height" });
});
