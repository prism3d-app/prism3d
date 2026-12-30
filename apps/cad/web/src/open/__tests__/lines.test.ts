import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import type { CutInput, ExtrudeInput } from "../../build/extrude";
import { EMPTY_DESIGN, type Step } from "../../design/design";
import { freshStorage } from "../../drafts/__tests__/fresh";
import type { LineAt } from "../../sketch/line";
import { sketchInputOf } from "../../sketch/sketch";
import { body, designWith, newOpen, view } from "./cut-fixture";

beforeEach(freshStorage);

const id = "s_outline";
const line = (id: string, length: string, angle: string) => ({ id, length, angle });
const leg = line("line_1", "6 mm", "0 deg");
const upright = line("line_2", "4 mm", "90 deg");
const openChain: LineAt<string> = { shape: "line", plane: "xy", x: "2 mm", y: "3 mm", segments: [leg, upright] };
const triangle = { ...openChain, close: "line_3" };
const saved = (input: Step["input"]): Step => ({
  id,
  type: "sketch",
  version: 4,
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

test("an open chain saves its formulas and stable segment IDs and can be closed after reopening", async () => {
  const onXz = { ...openChain, plane: "xz", segments: [leg, { ...upright, length: "2 * 2 mm" }] } as const;
  const opened = newOpen(EMPTY_DESIGN);
  let copy: ReturnType<typeof newOpen> | undefined;
  try {
    expect(await opened.run(add(onXz))).toEqual({ ok: true, value: [id] });
    const file = await opened.pack();
    if (!file) throw new Error("Expected an open sketch package");
    copy = newOpen(file);
    await view(copy, 1, []);
    const step = copy.shown.state.design.steps[0];
    if (!step) throw new Error("Missing saved line sketch");
    expect(step).toEqual({ ...saved(onXz), version: 14 });
    expect(sketchInputOf(step)).toEqual(onXz);
    expect(await copy.previewExtrude(1, extrude)).toBeUndefined();
    expect(await copy.run({ type: "step.change", step: id, input: { ...onXz, close: "line_3" } })).toEqual({
      ok: true,
      value: [],
    });
    expect(await copy.run(raise(extrude))).toEqual({ ok: true, value: ["s_raise"] });
    await view(copy, 3, ["s_raise/1"]);
    const measurement = await copy.measure(3, [{ body: "s_raise/1", kind: "body", index: 0 }]);
    expect(measurement).toMatchObject({ kind: "body", sizeMm: [6, 3, 4], volumeMm3: 36 });
    const names = copy.drawing.selection.models[0]?.parts?.topology.faces.flatMap(({ names }) => names);
    expect(names?.sort()).toEqual(
      ["end", "side/line_1", "side/line_2", "side/line_3", "start"].map((name) => `s_raise/${name}`),
    );
  } finally {
    copy?.close();
    opened.close();
  }
});

test("a closed chain on a named face previews and cuts inward without changing the support ID", async () => {
  const face = { kind: "face", face: "s_plate/end" };
  const opened = newOpen(designWith(saved({ ...triangle, face })));
  const cut: CutInput = { ...extrude, target: { kind: "body", body }, reverse: true };
  try {
    await view(opened, 1);
    expect(opened.shown.sketchFrames?.get(id)).toMatchObject({ origin: [0, 0, 10], support: body });
    expect(await opened.previewCut(1, cut)).toMatchObject({ status: "ready" });
    expect(await opened.run(raise(cut))).toEqual({ ok: true, value: ["s_raise"] });
    await view(opened, 2);
    const measurement = await opened.measure(2, [{ body, kind: "body", index: 0 }]);
    if (measurement?.kind !== "body") throw new Error("Expected one remaining solid");
    expect(measurement.volumeMm3).toBeCloseTo(5964, 6);
  } finally {
    opened.close();
  }
});

test("adding axes to a v13 line requires one explicit, undoable upgrade and refuses a driving angle", async () => {
  const old = { ...saved(openChain), version: 13 };
  const opened = newOpen({ ...EMPTY_DESIGN, steps: [old] });
  try {
    await view(opened, 1, []);
    const base = { ...leg, axis: "horizontal", angle: "180 deg", driving: "length" } as const;
    const drop = { ...upright, axis: "vertical", angle: "-90 deg" } as const;
    const input = { ...openChain, x: "0 mm", y: "0 mm", segments: [base, drop] };
    const change = { type: "step.change", step: id, input };
    expect(await opened.run(change)).toEqual({
      ok: false,
      refusal: { code: "invalid", field: "input.segments.0.axis" },
    });
    const conflict = { ...input, segments: [base, { ...drop, driving: "angle" }] };
    expect(await opened.run({ ...change, version: 14, input: conflict })).toEqual({
      ok: false,
      refusal: { code: "invalid", field: "input.segments.1.axis" },
    });
    expect(opened.shown.state.design.steps).toEqual([old]);
    expect(await opened.run({ ...change, version: 14 })).toEqual({ ok: true, value: [] });
    const upgraded = { ...old, version: 14, input };
    expect(opened.shown.state.design.steps).toEqual([upgraded]);
    opened.undo();
    await view(opened, 3, []);
    expect(opened.shown.state.design.steps).toEqual([old]);
    opened.redo();
    await view(opened, 4, []);
    expect(opened.shown.state.design.steps).toEqual([upgraded]);
    const outline = opened.sketches.visible(opened.shown.state.design.steps)[0];
    expect(outline?.geometry.points).toEqual(new Float32Array([0, 0, 0, -6, 0, 0, -6, 0, 0, -6, -4, 0]));
  } finally {
    opened.close();
  }
});

const meeting = [leg, upright, line("back", "6 mm", "180 deg"), line("down", "4 mm", "-90 deg")];

test("an explicit close accepts a chain whose exact endpoint already meets its start", async () => {
  const opened = newOpen({ ...EMPTY_DESIGN, steps: [saved({ ...openChain, segments: meeting, close: "join" })] });
  try {
    await view(opened, 1, []);
    expect(await opened.run(raise(extrude))).toEqual({ ok: true, value: ["s_raise"] });
    await view(opened, 2, ["s_raise/1"]);
    const measurement = await opened.measure(2, [{ body: "s_raise/1", kind: "body", index: 0 }]);
    expect(measurement).toMatchObject({ kind: "body", volumeMm3: 72 });
    const names = opened.drawing.selection.models[0]?.parts?.topology.faces.flatMap(({ names }) => names);
    expect(names?.includes("s_raise/side/join")).toBe(false);
  } finally {
    opened.close();
  }
});

const boundaryCases = [
  ["ends that meet without a close action", { segments: meeting }],
  [
    "a crossing closure",
    {
      segments: [line("a", "10 mm", "45 deg"), line("b", "6 mm", "180 deg"), line("c", "10 mm", "-45 deg")],
      close: "d",
    },
  ],
  ["a backtracking closure", { segments: [leg, line("back", "3 mm", "180 deg")], close: "end" }],
] as const;

test.each(boundaryCases)(
  "preview and commit refuse %s without losing the last good model",
  async (_scenario, chain) => {
    const opened = newOpen(designWith(saved({ ...openChain, ...chain })));
    const cut: CutInput = { ...extrude, target: { kind: "body", body } };
    try {
      await view(opened, 1);
      expect(await opened.previewExtrude(1, extrude)).toBeUndefined();
      expect(await opened.previewCut(1, cut)).toEqual({ status: "refused", reason: "unavailable" });
      const last = opened.drawing.bodies;
      expect(await opened.run(raise(cut))).toEqual({ ok: true, value: ["s_raise"] });
      await waitFor(() => expect(opened.shown.failures.get("s_raise")).toEqual({ reason: "impossible", items: [] }));
      expect(opened.shown.stopped).toBeUndefined();
      expect(opened.shown.view?.number).toBe(1);
      expect(opened.drawing.bodies).toBe(last);
      expect(await opened.run({ type: "step.change", step: id, input: triangle })).toEqual({ ok: true, value: [] });
      await view(opened, 3);
    } finally {
      opened.close();
    }
  },
);

test("line commands refuse invalid IDs and evaluate typed angle and length as different quantities", async () => {
  const opened = newOpen(EMPTY_DESIGN);
  try {
    for (const [input, field] of [
      [{ ...openChain, segments: [leg, { ...upright, id: leg.id }] }, "input.segments.1.id"],
      [{ ...triangle, close: leg.id }, "input.close"],
      [{ ...triangle, close: "unsafe/id" }, "input.close"],
    ] as const) {
      expect(await opened.run(add(input))).toMatchObject({ ok: false, refusal: { code: "invalid", field } });
    }
    expect(await opened.run(add({ ...openChain, segments: [{ ...leg, angle: "90 mm" }] }))).toMatchObject({
      ok: false,
      refusal: { code: "formula", field: "input.segments.0.angle", reason: "kind" },
    });
    expect(opened.shown.state.design.steps).toEqual([]);
    expect(await opened.run(add({ ...openChain, segments: [{ ...leg, length: "-2 mm" }] }))).toEqual({
      ok: true,
      value: [id],
    });
    await waitFor(() => expect(opened.shown.failures.get(id)).toEqual({ reason: "impossible", items: [] }));
  } finally {
    opened.close();
  }
});
