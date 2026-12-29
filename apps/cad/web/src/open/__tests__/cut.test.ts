import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import { OtherEngine } from "../../build/__tests__/steps";
import { freshStorage } from "../../drafts/__tests__/fresh";
import type { OpenDesign } from "../open-design";
import { body, cut, designWith, newOpen, plate, profile, view } from "./cut-fixture";

beforeEach(freshStorage);

async function volume(open: OpenDesign, number: number) {
  const measure = await open.measure(number, [{ body, kind: "body", index: 0 }]);
  if (measure?.kind !== "body") throw new Error("Missing solid measurement");
  return measure.volumeMm3;
}

test("a cut preserves the target name and solid ID through undo, redo and native package reopen", async () => {
  const engine = new OtherEngine();
  const open = newOpen(designWith(profile("s_outline", 10, 5, 10, 5)), engine);
  let reopened: OpenDesign | undefined;
  try {
    await view(open, 1);
    expect(await volume(open, 1)).toBeCloseTo(6000, 6);
    expect(await open.run(cut())).toEqual({ ok: true, value: ["s_cutout"] });
    await view(open, 2);
    expect(await volume(open, 2)).toBeCloseTo(5500, 6);
    expect(engine.held).toBe(2); // Retained plate and cut result; the cutting tool is released.
    expect(open.shown.state.design.bodies).toEqual([{ id: body, name: "Original plate" }]);
    const model = open.drawing.selection.models[0];
    const names = model?.parts?.topology.faces.flatMap((face) => face.names);
    expect(names).toEqual(expect.arrayContaining(["s_plate/end", "s_cutout/side/front"]));

    open.undo();
    await view(open, 3);
    expect(await volume(open, 3)).toBeCloseTo(6000, 6);
    open.redo();
    await view(open, 4);
    expect(await volume(open, 4)).toBeCloseTo(5500, 6);

    const file = await open.pack();
    if (!file) throw new Error("Missing design package");
    const copy = newOpen(file);
    reopened = copy;
    await view(copy, 1);
    expect(await volume(copy, 1)).toBeCloseTo(5500, 6);
    expect(copy.shown.state.design.steps[3]).toMatchObject({ id: "s_cutout", version: 4, input: cut().input });
  } finally {
    reopened?.close();
    open.close();
  }
});

test.each([
  ["split", profile("s_outline", 12, -5, 6, 30)],
  ["empty", profile("s_outline", -5, -5, 40, 30)],
  ["no-material", profile("s_outline", 30, 0, 5, 20)],
] as const)(
  "a cut that would leave %s keeps the last good drawing and releases temporary solids",
  async (outcome, outline) => {
    const engine = new OtherEngine();
    const open = newOpen(designWith(outline), engine);
    try {
      await view(open, 1);
      const previous = open.drawing.bodies;
      expect(await open.run(cut())).toEqual({ ok: true, value: ["s_cutout"] });
      await waitFor(() => expect(open.shown.failures.get("s_cutout")).toEqual({ reason: "cut", outcome }));
      expect(open.drawing.bodies).toBe(previous);
      expect(engine.held).toBe(1);
      expect(await volume(open, 1)).toBeCloseTo(6000, 6);
      open.undo();
      await view(open, 3);
    } finally {
      open.close();
    }
  },
);

test("a cut never substitutes the only visible body for a missing target", async () => {
  const open = newOpen(designWith(profile("s_outline", 10, 5, 10, 5)));
  try {
    await view(open, 1);
    expect(await open.run(cut("10 mm", "s_plate/2"))).toEqual({ ok: true, value: ["s_cutout"] });
    await waitFor(() =>
      expect(open.shown.failures.get("s_cutout")).toEqual({ reason: "missing", field: "input.target" }),
    );
    expect(await volume(open, 1)).toBeCloseTo(6000, 6);
  } finally {
    open.close();
  }
});

test.each([[true], [false]])("a new body rejects reverse: %s without a cut target", async (reverse) => {
  const open = newOpen(designWith(profile("s_outline", 10, 5, 10, 5)));
  try {
    await view(open, 1);
    const command = cut();
    const { profile, distance } = command.input;
    expect(await open.run({ ...command, input: { profile, distance, reverse } })).toEqual({
      ok: false,
      refusal: { code: "invalid", field: "input.reverse" },
    });
    expect(open.shown.canUndo).toBe(false);
  } finally {
    open.close();
  }
});

test("through all needs a target and is an alternative to a depth", async () => {
  const open = newOpen(designWith(profile("s_outline", 10, 5, 10, 5)));
  try {
    await view(open, 1);
    const command = cut();
    const { profile, target } = command.input;
    const invalid = [
      [{ profile, end: "through" }, "input.target"],
      [{ profile, target, end: "through", distance: "5 mm" }, "input.distance"],
      [{ profile, target }, "input.distance"],
    ] as const;
    for (const [input, field] of invalid) {
      expect(await open.run({ ...command, input })).toEqual({ ok: false, refusal: { code: "invalid", field } });
    }
    expect(open.shown.canUndo).toBe(false);
  } finally {
    open.close();
  }
});

test.each(["depth", "through"] as const)("%s cuts just the named body even when another overlaps it", async (end) => {
  const source = designWith(profile("s_outline", 10, 5, 10, 5));
  source.steps.splice(2, 0, { ...plate, id: "s_twin", name: "Twin" });
  const open = newOpen(source);
  try {
    await waitFor(() => expect(open.shown.view).toEqual({ number: 1, bodies: [body, "s_twin/1"] }));
    const command = cut("4 mm");
    const { profile, target } = command.input;
    const input = end === "through" ? { profile, target, end } : command.input;
    expect(await open.run({ ...command, input })).toEqual({ ok: true, value: ["s_cutout"] });
    await waitFor(() => expect(open.shown.view).toEqual({ number: 2, bodies: [body, "s_twin/1"] }));
    expect(await volume(open, 2)).toBeCloseTo(end === "through" ? 5500 : 5800, 6);
    expect(await open.measure(2, [{ body: "s_twin/1", kind: "body", index: 0 }])).toMatchObject({
      kind: "body",
      volumeMm3: expect.closeTo(6000, 6),
    });
  } finally {
    open.close();
  }
});
