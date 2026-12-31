import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import { freshStorage } from "../../drafts/__tests__/fresh";
import type { CutPreview } from "../cut-preview";
import type { OpenDesign } from "../open-design";
import { body, cut, designWith, newOpen, plate, profile, view } from "./cut-fixture";

beforeEach(freshStorage);

function outline(x: number, y: number, width: number, height: number, offset = 4) {
  const flat = profile("s_outline", x, y, width, height);
  return {
    ...flat,
    version: 10,
    input: { ...flat.input, placement: { distance: `${offset} mm`, angle: "0 deg", axis: "across" } },
  };
}

const command = cut("2 mm");
const oneSide = command.input;
const bothSides = { ...oneSide, oppositeDistance: "3 mm" };
const change = (input: unknown) => ({ type: "step.change", step: command.id, input });
const unavailable = { status: "refused", reason: "unavailable" } as const;

function removedBounds(preview: CutPreview | undefined) {
  if (preview?.status !== "ready" || preview.drawing.status !== "ready") throw new Error("Expected a Cut preview");
  expect(preview.drawing.bodies.map(({ id }) => id)).toEqual(["s_preview/1", "s_preview/2"]);
  const points = preview.drawing.bodies[1]?.mesh?.points;
  if (!points) throw new Error("Expected the removed material");
  return [0, 1, 2].map((axis) => {
    const along = points.filter((_, index) => index % 3 === axis);
    return [Math.min(...along), Math.max(...along)];
  });
}

async function expectVolume(open: OpenDesign, number: number, volume: number, id = body) {
  expect(await open.measure(number, [{ body: id, kind: "body", index: 0 }])).toMatchObject({
    kind: "body",
    volumeMm3: expect.closeTo(volume, 6),
  });
}

test("two-sided Cut previews only the removed material and cuts only the explicit, overlapping target", async () => {
  const twin = { ...plate, id: "s_twin" };
  const source = designWith(outline(-2, 5, 10, 5));
  source.steps.push(twin);
  const bodies = [body, "s_twin/1"];
  const open = newOpen(source);
  let copy: OpenDesign | undefined;
  try {
    await view(open, 1, bodies);
    const shown = open.shown;
    expect(removedBounds(await open.previewCut(1, bothSides))).toEqual([
      [0, 8],
      [5, 10],
      [1, 6],
    ]);
    expect(open.shown).toBe(shown);
    expect(await open.run({ ...command, input: bothSides })).toEqual({ ok: true, value: [command.id] });
    await view(open, 2, bodies);
    await expectVolume(open, 2, 5800);
    await expectVolume(open, 2, 6000, `${twin.id}/1`);
    const file = await open.pack();
    if (!file) throw new Error("Expected a package");
    copy = newOpen(file);
    await view(copy, 1, bodies);
    expect(copy.shown.state.design.steps.at(-1)).toMatchObject({ id: command.id, version: 6, input: bothSides });
    expect(copy.shown.state.design.bodies).toEqual([{ id: body, name: "Original plate" }]);
    expect(removedBounds(await copy.previewCut(1, bothSides, command.id))).toEqual([
      [0, 8],
      [5, 10],
      [1, 6],
    ]);
  } finally {
    copy?.close();
    open.close();
  }
});

test("a cut can preview an upgrade without retargeting; only an explicit edit upgrades its saved version", async () => {
  const source = designWith(outline(-2, 5, 10, 5));
  const legacy = { ...plate, id: command.id, version: 2, input: oneSide };
  source.steps.push(legacy);
  const open = newOpen(source);
  try {
    await view(open, 1);
    await expectVolume(open, 1, 5920);
    expect(removedBounds(await open.previewCut(1, bothSides, command.id))).toEqual([
      [0, 8],
      [5, 10],
      [1, 6],
    ]);
    const wrongBody = { ...bothSides, target: { kind: "body", body: "s_plate/2" } } as const;
    expect(await open.previewCut(1, wrongBody, command.id)).toEqual(unavailable);
    expect(await open.run(change(bothSides))).toEqual({
      ok: false,
      refusal: { code: "invalid", field: "input.oppositeDistance" },
    });
    expect(await open.run({ ...change(bothSides), version: 6 })).toEqual({ ok: true, value: [] });
    await view(open, 2);
    await expectVolume(open, 2, 5800);
    expect(removedBounds(await open.previewCut(2, oneSide, command.id))).toEqual([
      [0, 8],
      [5, 10],
      [4, 6],
    ]);
    expect(await open.run(change(oneSide))).toEqual({ ok: true, value: [] });
    await view(open, 3);
    await expectVolume(open, 3, 5920);
    expect(open.shown.state.design.steps[3]).toEqual({ ...legacy, version: 6 });
  } finally {
    open.close();
  }
});

test.each([
  ["no-material", outline(-2, 5, 10, 5, 12), "4 mm", "1 mm", 5920],
  ["empty", outline(-5, -5, 40, 30), "2 mm", "5 mm", 1200],
  ["split", outline(10, -5, 2, 30), "2 mm", "5 mm", 5680],
] as const)(
  "two-sided Cut refuses %s in preview and replay and keeps the previous cut",
  async (reason, tool, before, bad, volume) => {
    const open = newOpen(designWith(tool));
    const accepted = { ...bothSides, distance: "8 mm", oppositeDistance: before };
    const rejected = { ...accepted, oppositeDistance: bad };
    try {
      await view(open, 1);
      expect(await open.run({ ...command, input: accepted })).toEqual({ ok: true, value: [command.id] });
      await view(open, 2);
      await expectVolume(open, 2, volume);
      const drawing = open.drawing.bodies;
      const shown = open.shown;
      expect(await open.previewCut(2, rejected, command.id)).toEqual({ status: "refused", reason });
      expect(open.shown).toBe(shown);
      expect(await open.run(change(rejected))).toEqual({ ok: true, value: [] });
      await waitFor(() => expect(open.shown.failures.get(command.id)).toEqual({ reason: "cut", outcome: reason }));
      expect(open.shown.view).toEqual({ number: 2, bodies: [body] });
      expect(open.drawing.bodies).toBe(drawing);
      expect(await open.previewCut(3, accepted, command.id)).toMatchObject({ status: "ready" });
      open.undo();
      await view(open, 4);
      await expectVolume(open, 4, volume);
    } finally {
      open.close();
    }
  },
);
