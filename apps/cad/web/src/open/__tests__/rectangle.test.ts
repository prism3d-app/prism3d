import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import { types as fixtureTypes, raised } from "../../build/__tests__/steps";
import { type Design, EMPTY_DESIGN } from "../../design/design";
import { readStepInput, StepTypes } from "../../design/step-types";
import { freshStorage } from "../../drafts/__tests__/fresh";
import { engine } from "../../engine/__tests__/model";
import { rectangleStep } from "../../sketch/rectangle";
import { sketchStep } from "../../sketch/sketch";
import { STEP_TYPES } from "../../step-types";
import { OpenDesign } from "../open-design";
import { type Given, LocalWorker } from "./workers";

beforeEach(freshStorage);

const ID = "s_base";
const DESIGN: Design = {
  ...EMPTY_DESIGN,
  parameters: [{ id: "p_wide", name: "side", kind: "length", value: "2 cm", note: "" }],
};
const INPUT = { shape: "rectangle", plane: "xz", x: "-3 mm", y: "1 in", width: "side * 2", height: "8 mm" };
const CIRCLE = { shape: "circle", plane: "yz", x: "2 mm", y: "1 in", diameter: "side" };

const open = (source: Design | Blob = DESIGN, given: Given = {}) =>
  new OpenDesign(
    "Bracket",
    source,
    { profile: "maker" },
    () => new LocalWorker({ start: async () => engine, ...given }),
  );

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
            steps: [{ id: ID, type: "sketch", version: 2, name: "Rectangle", enabled: true, input: INPUT }],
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

test("a later step can extrude the worker's resolved rectangle on its chosen plane", async () => {
  const sketch = STEP_TYPES.latest("sketch");
  const extrude = fixtureTypes.latest("extrude");
  if (!sketch || !extrude) throw new Error("Expected sketch and test extrusion types");
  const raisedStep = raised("s_solid", ID, "5 mm");
  const opened = open(DESIGN, { types: new StepTypes([sketch, extrude]) });
  try {
    expect(await opened.run(add())).toEqual({ ok: true, value: [ID] });
    expect(
      await opened.run({
        type: "step.add",
        step: raisedStep.type,
        id: raisedStep.id,
        name: "Solid",
        input: raisedStep.input,
      }),
    ).toEqual({ ok: true, value: ["s_solid"] });
    await waitFor(() => expect(opened.shown.view).toEqual({ number: 3, bodies: ["s_solid/1"] }));
    const measured = await opened.measure(3, [{ body: "s_solid/1", kind: "body", index: 0 }]);
    if (measured?.kind !== "body") throw new Error("Expected a solid measurement");
    expect(measured.sizeMm[0]).toBeCloseTo(40, 6);
    expect(measured.sizeMm[1]).toBeCloseTo(5, 6);
    expect(measured.sizeMm[2]).toBeCloseTo(8, 6);
  } finally {
    opened.close();
  }
});

test("a circle saves formula text, reopens, and is a true circular profile for later steps", async () => {
  const extrude = fixtureTypes.latest("extrude");
  if (!extrude) throw new Error("Expected the extrusion fixture");
  const given = { types: new StepTypes([rectangleStep, sketchStep, extrude]) };
  const opened = open(DESIGN, given);
  let restored: OpenDesign | undefined;
  try {
    expect(await opened.run({ ...add(), name: "Circle", input: CIRCLE })).toEqual({ ok: true, value: [ID] });
    const file = await opened.pack();
    if (!file) throw new Error("Expected a sketch package");
    restored = open(file, given);
    expect(await restored.opened).toBeUndefined();
    expect(restored.shown.state.design.steps[0]).toMatchObject({ version: 2, input: CIRCLE });
    const step = raised("s_solid", ID, "5 mm");
    expect(
      await restored.run({ type: "step.add", step: step.type, id: step.id, name: step.name, input: step.input }),
    ).toMatchObject({ ok: true });
    const design = restored;
    await waitFor(() => expect(design.shown.view?.bodies).toEqual(["s_solid/1"]));
    const measured = await design.measure(design.shown.state.number, [{ body: "s_solid/1", kind: "body", index: 0 }]);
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
