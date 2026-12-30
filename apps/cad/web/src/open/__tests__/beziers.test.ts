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
const span = { id: "p_span", name: "span", kind: "length", value: "10 mm", note: "" } as const;
const withSpan = (design: Design): Design => ({ ...design, parameters: [span] });
// Between this arch and its chord there are exactly 60 mm².
const arch = {
  kind: "bezier",
  id: "arch",
  startHandleX: "2 mm",
  startHandleY: "3 mm + span",
  endHandleX: " 2 mm + span ",
  endHandleY: "3 mm + span",
  endX: "2 mm + span",
  endY: "6 mm / 2",
} as const;
const leaf: PathAt<string> = { shape: "path", plane: "xy", x: "2 mm", y: "3 mm", segments: [arch], close: "close" };
const loop = { ...arch, startHandleX: "17 mm", endHandleX: "-3 mm" };
const saved = (input: Step["input"], version = 9): Step => ({
  id,
  type: "sketch",
  version,
  enabled: true,
  name: "Outline",
  madeBy: "person",
  input,
});
const add = (input: Step["input"]) => ({ type: "step.add", step: "sketch", id, name: "Outline", input });
const extrude: ExtrudeInput = { profile: { kind: "step", step: id }, distance: "3 mm" };
const raise = { type: "step.add", step: "extrude", id: "s_raise", name: "Raise", input: extrude };
const facesOf = (open: ReturnType<typeof newOpen>) =>
  open.drawing.selection.models[0]?.parts?.topology.faces.flatMap(({ names }) => names).sort();

test("only version 9 and later know a Bézier segment; earlier paths keep their own schema", () => {
  const v8 = STEP_TYPES.find({ type: "sketch", version: 8 });
  const latest = STEP_TYPES.latest("sketch");
  if (!v8 || !latest) throw new Error("Expected registered sketch versions");
  expect(latest.version).toBe(9);
  expect(readStepInput(latest, leaf)).toEqual({ ok: true, value: leaf });
  expect(readStepInput(v8, leaf)).toEqual({ ok: false, field: "input.segments.0.startHandleX" });
  const arc = { kind: "arc", id: "rim", radius: "4 mm", start: "0 deg", sweep: "90 deg" };
  expect(readStepInput(v8, { ...leaf, segments: [{ ...arc, endX: "1 mm" }] })).toEqual({
    ok: false,
    field: "input.segments.0.endX",
  });
  expect(readStepInput(v8, { ...leaf, segments: [arc] })).toMatchObject({ ok: true });
});

test("a curve keeps its formulas and its named wall when the exact solid is rebuilt from a package", async () => {
  const opened = newOpen(withSpan(EMPTY_DESIGN));
  let copy: ReturnType<typeof newOpen> | undefined;
  try {
    expect(await opened.run(add(leaf))).toEqual({ ok: true, value: [id] });
    expect(await opened.run(raise)).toEqual({ ok: true, value: ["s_raise"] });
    await view(opened, 3, [solid]);
    const packed = await opened.pack();
    if (!packed) throw new Error("Expected a package with the curve");
    copy = newOpen(packed);
    await view(copy, 1, [solid]);
    const step = copy.shown.state.design.steps[0];
    if (!step) throw new Error("Expected the reopened path");
    expect(step).toEqual(saved(leaf));
    expect(sketchInputOf(step)).toEqual(leaf);
    const measured = await copy.measure(1, [{ body: solid, kind: "body", index: 0 }]);
    if (measured?.kind !== "body") throw new Error("Expected a rebuilt body");
    expect(measured.volumeMm3).toBeCloseTo(180, 6);
    expect(facesOf(copy)).toEqual(["s_raise/end", "s_raise/side/arch", "s_raise/side/close", "s_raise/start"]);

    // The parameter moves both handles and the end; the solid follows the same curve.
    expect(await copy.run({ type: "parameter.change", parameter: span.id, value: "20 mm" })).toMatchObject({
      ok: true,
    });
    await view(copy, 2, [solid]);
    const grown = await copy.measure(2, [{ body: solid, kind: "body", index: 0 }]);
    expect(grown).toMatchObject({ kind: "body", volumeMm3: expect.closeTo(720, 6) });
  } finally {
    copy?.close();
    opened.close();
  }
});

test("a curve cuts the selected body with its own named face and undoes cleanly", async () => {
  const design = newOpen(withSpan(designWith(saved(leaf))));
  try {
    await view(design, 1);
    expect(await design.run(cut("3 mm"))).toEqual({ ok: true, value: ["s_cutout"] });
    await view(design, 2);
    const request = [{ body, kind: "body", index: 0 }] as const;
    expect(await design.measure(2, request)).toMatchObject({ kind: "body", volumeMm3: expect.closeTo(6000 - 180, 6) });
    expect(facesOf(design)).toEqual(expect.arrayContaining(["s_cutout/side/arch"]));
    design.undo();
    await view(design, 3);
    expect(await design.measure(3, request)).toMatchObject({ kind: "body", volumeMm3: expect.closeTo(6000, 6) });
  } finally {
    design.close();
  }
});

test("a reopened curve that loops refuses a solid until its handles are repaired", async () => {
  const initial = newOpen(withSpan(designWith(saved({ ...leaf, segments: [loop] }))));
  let copy: ReturnType<typeof newOpen> | undefined;
  const cutting: CutInput = { ...extrude, target: { kind: "body", body } };
  try {
    await view(initial, 1);
    const packed = await initial.pack();
    if (!packed) throw new Error("Expected a package containing the looping sketch");
    const reopened = newOpen(packed);
    copy = reopened;
    await view(reopened, 1);
    expect(sketchInputOf(reopened.shown.state.design.steps[2] ?? saved({}))).toMatchObject({ segments: [loop] });
    expect(await reopened.previewExtrude(1, extrude)).toBeUndefined();
    expect(await reopened.previewCut(1, cutting)).toEqual({ status: "refused", reason: "unavailable" });
    expect(await reopened.run(raise)).toEqual({ ok: true, value: ["s_raise"] });
    await waitFor(() => expect(reopened.shown.failures.get("s_raise")?.reason).toBe("impossible"));
    expect(reopened.shown.view).toEqual({ number: 1, bodies: [body] });
    expect(await reopened.run({ type: "step.change", step: id, input: leaf })).toEqual({ ok: true, value: [] });
    await view(reopened, 3, [body, solid]);
  } finally {
    copy?.close();
    initial.close();
  }
});

test("an earlier path takes a curve only with an explicit upgrade, and undo restores its version", async () => {
  const lead = { kind: "line", id: "lead", length: "10 mm", angle: "0 deg" } as const;
  const old = { shape: "path", plane: "xy", x: "2 mm", y: "3 mm", segments: [lead] } as const;
  const curved = { ...old, segments: [lead, { ...arch, endX: "2 mm", endY: "3 mm + span" }] };
  const design = newOpen(withSpan({ ...EMPTY_DESIGN, steps: [saved(old, 5)] }));
  try {
    await design.opened;
    expect(await design.run({ type: "step.change", step: id, input: curved })).toEqual({
      ok: false,
      refusal: { code: "invalid", field: "input.segments.1.startHandleX" },
    });
    expect(await design.run({ type: "step.change", step: id, version: 9, input: curved })).toEqual({
      ok: true,
      value: [],
    });
    expect(design.shown.state.design.steps[0]).toEqual(saved(curved));
    design.undo();
    await waitFor(() => expect(design.shown.state.design.steps[0]).toEqual(saved(old, 5)));
  } finally {
    design.close();
  }
});

test.each([
  ["a length on a curve", { ...arch, length: "4 mm" }, "input.segments.0.length"],
  ["a curve without an end", { ...arch, endY: undefined }, "input.segments.0.endY"],
  [
    "a handle on a line",
    { kind: "line", id: "lead", length: "4 mm", angle: "0 deg", endX: "1 mm" },
    "input.segments.0.endX",
  ],
  ["an unknown kind", { ...arch, kind: "spline" }, "input.segments.0.kind"],
] as const)("a path with %s is refused at the exact input field", async (_case, segment, field) => {
  const opened = newOpen(withSpan(EMPTY_DESIGN));
  try {
    const input = { ...leaf, segments: [JSON.parse(JSON.stringify(segment))] };
    expect(await opened.run(add(input))).toEqual({ ok: false, refusal: { code: "invalid", field } });
    expect(opened.shown.state.design.steps).toEqual([]);
  } finally {
    opened.close();
  }
});

test("a handle position is evaluated as a length, not as an angle", async () => {
  const opened = newOpen(withSpan(EMPTY_DESIGN));
  try {
    expect(await opened.run(add({ ...leaf, segments: [{ ...arch, endHandleY: "30 deg" }] }))).toMatchObject({
      ok: false,
      refusal: { code: "formula", field: "input.segments.0.endHandleY", reason: "kind" },
    });
  } finally {
    opened.close();
  }
});
