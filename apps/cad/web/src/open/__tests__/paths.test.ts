import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import type { CutInput, ExtrudeInput } from "../../build/extrude";
import { type Design, EMPTY_DESIGN, type Step } from "../../design/design";
import { readStepInput } from "../../design/step-types";
import { freshStorage } from "../../drafts/__tests__/fresh";
import type { PathAt } from "../../sketch/path";
import { sketchInputOf } from "../../sketch/sketch";
import { STEP_TYPES } from "../../step-types";
import { body, cut, designWith, newOpen, view } from "./cut-fixture";

beforeEach(freshStorage);

const id = "s_outline";
const solid = "s_raise/1";
const radius = { id: "p_radius", name: "r", kind: "length", value: "4 mm", note: "" } as const;
const withRadius = (design: Design): Design => ({ ...design, parameters: [radius] });
const arc = { kind: "arc", id: "rim", radius: " r ", start: "0 deg", sweep: "180 deg / 2" } as const;
const line = (id: string, length: string, angle: string) => ({ kind: "line" as const, id, length, angle });
const quarter: PathAt<string> = {
  shape: "path",
  plane: "xy",
  x: "2 mm",
  y: "3 mm",
  segments: [arc, line("radius", "r", "-90 deg")],
  close: "close",
};
const saved = (input: Step["input"]): Step => ({
  id,
  type: "sketch",
  version: 5,
  enabled: true,
  name: "Outline",
  madeBy: "person",
  input,
});
const add = (input: Step["input"]) => ({ type: "step.add", step: "sketch", id, name: "Outline", input });
const extrude: ExtrudeInput = { profile: { kind: "step", step: id }, distance: "3 mm" };
const raise = (input: ExtrudeInput | CutInput) => ({
  type: "step.add",
  step: "extrude",
  id: "s_raise",
  name: "Raise",
  input,
});

test("the v4 line schema keeps its untagged segments and knows nothing about paths", () => {
  const v4 = STEP_TYPES.find({ type: "sketch", version: 4 });
  if (!v4) throw new Error("Expected a registered version 4 sketch");
  const legacy = {
    shape: "line",
    plane: "xy",
    x: "2 mm",
    y: "3 mm",
    segments: [{ id: "lead", length: "4 mm", angle: "45 deg" }],
  };
  expect(readStepInput(v4, legacy)).toEqual({ ok: true, value: legacy });
  expect(readStepInput(v4, quarter)).toEqual({ ok: false, field: "input.shape" });
  expect(readStepInput(v4, { ...legacy, segments: [line("lead", "4 mm", "45 deg")] })).toEqual({
    ok: false,
    field: "input.segments.0.kind",
  });
});

test("a mixed path keeps formula sources and named sides when its exact solid is rebuilt from a package", async () => {
  const opened = newOpen(withRadius(EMPTY_DESIGN));
  let copy: ReturnType<typeof newOpen> | undefined;
  try {
    expect(await opened.run(add(quarter))).toEqual({ ok: true, value: [id] });
    expect(await opened.run(raise(extrude))).toEqual({ ok: true, value: ["s_raise"] });
    await view(opened, 3, [solid]);
    const packed = await opened.pack();
    if (!packed) throw new Error("Expected a mixed path package");
    copy = newOpen(packed);
    await view(copy, 1, [solid]);
    const step = copy.shown.state.design.steps[0];
    if (!step) throw new Error("Expected the reopened path");
    expect(step).toEqual({ ...saved(quarter), version: 16 });
    expect(sketchInputOf(step)).toEqual(quarter);

    const measured = await copy.measure(1, [{ body: solid, kind: "body", index: 0 }]);
    if (measured?.kind !== "body") throw new Error("Expected a rebuilt body");
    expect(measured.volumeMm3).toBeCloseTo(12 * Math.PI, 6);
    const names = copy.drawing.selection.models[0]?.parts?.topology.faces.flatMap(({ names }) => names);
    expect(names?.sort()).toEqual([
      "s_raise/end",
      "s_raise/side/close",
      "s_raise/side/radius",
      "s_raise/side/rim",
      "s_raise/start",
    ]);
  } finally {
    copy?.close();
    opened.close();
  }
});

test("a reopened path keeps its vertical radius and driving length when a parameter rebuilds the solid", async () => {
  const down = { ...line("radius", " r ", "-90 deg"), axis: "vertical", driving: "length" } as const;
  const input: PathAt<string> = { ...quarter, segments: [arc, down] };
  const opened = newOpen(withRadius(EMPTY_DESIGN));
  let copy: ReturnType<typeof newOpen> | undefined;
  try {
    expect(await opened.run(add(input))).toEqual({ ok: true, value: [id] });
    expect(await opened.run(raise(extrude))).toEqual({ ok: true, value: ["s_raise"] });
    const packed = await opened.pack();
    if (!packed) throw new Error("Expected a constrained path package");
    copy = newOpen(packed);
    await view(copy, 1, [solid]);
    const sketch = { ...saved(input), version: 16 };
    expect(copy.shown.state.design.steps[0]).toEqual(sketch);
    expect(await copy.run({ type: "parameter.change", parameter: radius.id, value: "8 mm" })).toEqual({
      ok: true,
      value: [],
    });
    await view(copy, 2, [solid]);
    expect(copy.shown.state.design.steps[0]).toEqual(sketch);
    const measured = await copy.measure(2, [{ body: solid, kind: "body", index: 0 }]);
    if (measured?.kind !== "body") throw new Error("Expected a rebuilt quarter cylinder");
    expect(measured.volumeMm3).toBeCloseTo(48 * Math.PI, 6);
    const points = copy.drawing.bodies[0]?.geometry.points ?? [];
    const xs = points.filter((_, at) => at % 3 === 0);
    const ys = points.filter((_, at) => at % 3 === 1);
    expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]).toEqual([2, 10, 3, 11]);
  } finally {
    copy?.close();
    opened.close();
  }
});

test("a reopened line crossing an arc refuses a solid and accepts it after the profile is repaired", async () => {
  const crossing = { ...quarter, segments: [arc, line("east", "3 mm", "0 deg"), line("south", "5 mm", "-90 deg")] };
  const initial = newOpen(withRadius(designWith(saved(crossing))));
  let copy: ReturnType<typeof newOpen> | undefined;
  const cut: CutInput = { ...extrude, target: { kind: "body", body } };
  try {
    await view(initial, 1);
    const packed = await initial.pack();
    if (!packed) throw new Error("Expected a package containing the crossed sketch");
    const reopened = newOpen(packed);
    copy = reopened;
    await view(reopened, 1);
    expect(await reopened.previewExtrude(1, extrude)).toBeUndefined();
    expect(await reopened.previewCut(1, cut)).toEqual({ status: "refused", reason: "unavailable" });
    expect(await reopened.run(raise(extrude))).toEqual({ ok: true, value: ["s_raise"] });
    await waitFor(() => expect(reopened.shown.failures.get("s_raise")?.reason).toBe("impossible"));
    expect(reopened.shown.view).toEqual({ number: 1, bodies: [body] });
    expect(await reopened.run({ type: "step.change", step: id, input: quarter })).toEqual({ ok: true, value: [] });
    await view(reopened, 3, [body, solid]);
  } finally {
    copy?.close();
    initial.close();
  }
});

test("a connected arc and lines cut the selected body with an exact curved face and undo cleanly", async () => {
  const design = newOpen(withRadius(designWith(saved(quarter))));
  try {
    await view(design, 1);
    expect(await design.run(cut("3 mm"))).toEqual({ ok: true, value: ["s_cutout"] });
    await view(design, 2);
    const request = [{ body, kind: "body", index: 0 }] as const;
    const result = await design.measure(2, request);
    if (result?.kind !== "body") throw new Error("Expected cut body");
    expect(result.volumeMm3).toBeCloseTo(6000 - 12 * Math.PI, 6);
    const names = design.drawing.selection.models[0]?.parts?.topology.faces.flatMap(({ names }) => names);
    expect(names).toEqual(expect.arrayContaining(["s_cutout/side/rim"]));
    design.undo();
    await view(design, 3);
    expect(await design.measure(3, request)).toMatchObject({ kind: "body", volumeMm3: expect.closeTo(6000, 6) });
  } finally {
    design.close();
  }
});

test.each([
  ["a rectangle width", { ...quarter, width: "5 mm" }, "input.width"],
  ["no segments", { ...quarter, segments: [] }, "input.segments"],
  [
    "more than 128 segments",
    { ...quarter, segments: Array.from({ length: 129 }, (_, at) => ({ ...arc, id: `arc_${at}` })) },
    "input.segments",
  ],
  ["a line field on an arc", { ...quarter, segments: [{ ...arc, angle: "0 deg" }] }, "input.segments.0.angle"],
  [
    "an arc without a sweep",
    { ...quarter, segments: [{ kind: "arc", id: "rim", radius: "r", start: "0 deg" }] },
    "input.segments.0.sweep",
  ],
  [
    "a segment without a kind",
    { ...quarter, segments: [{ id: "lead", length: "r", angle: "0 deg" }] },
    "input.segments.0.kind",
  ],
  ["a duplicate segment ID", { ...quarter, segments: [arc, line(arc.id, "r", "0 deg")] }, "input.segments.1.id"],
  ["a reused closing ID", { ...quarter, close: arc.id }, "input.close"],
] as const)("a path with %s is refused at the exact input field", async (_case, input, field) => {
  const opened = newOpen(withRadius(EMPTY_DESIGN));
  try {
    expect(await opened.run(add(input))).toEqual({ ok: false, refusal: { code: "invalid", field } });
    expect(opened.shown.state.design.steps).toEqual([]);
  } finally {
    opened.close();
  }
});

test("a path sweep is evaluated as an angle, not as a length", async () => {
  const opened = newOpen(withRadius(EMPTY_DESIGN));
  try {
    expect(await opened.run(add({ ...quarter, segments: [{ ...arc, sweep: "r" }] }))).toMatchObject({
      ok: false,
      refusal: { code: "formula", field: "input.segments.0.sweep", reason: "kind" },
    });
  } finally {
    opened.close();
  }
});
