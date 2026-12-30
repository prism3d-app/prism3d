import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import { EMPTY_DESIGN } from "../../design/design";
import { freshStorage } from "../../drafts/__tests__/fresh";
import type { SketchInput } from "../../sketch/sketch";
import { newOpen, view } from "./cut-fixture";

beforeEach(freshStorage);

const id = "s_outline";
const gap = { id: "p_space", name: "gap", kind: "length", value: "4 mm", note: "" } as const;
const angle = { id: "p_bend", name: "bend", kind: "angle", value: "90 deg", note: "" } as const;
const design = { ...EMPTY_DESIGN, parameters: [gap, angle] };
const origin = { plane: "xy", x: "0 mm", y: "0 mm" } as const;
const outline = {
  ...origin,
  shape: "line",
  segments: [
    { id: "base", angle: "0 deg", length: " 10 mm ", driving: "both" },
    { id: "rise", angle: "80 deg", length: "3 mm" },
    { id: "top", angle: "160 deg", length: "2 mm" },
  ],
  relations: [
    { kind: "distance", first: "base", second: "top", distance: " gap " },
    { kind: "equal", first: "base", second: "top" },
    { kind: "parallel", first: "top", second: "base" },
    { kind: "angle", first: "rise", second: "base", angle: "bend" },
  ],
} as const;
const add = (input: SketchInput) => ({ type: "step.add", step: "sketch", id, name: "Outline", input });
const change = (value: string) => ({ type: "parameter.change", parameter: gap.id, value });
function points(opened: ReturnType<typeof newOpen>) {
  return opened.sketches.visible(opened.shown.state.design.steps)[0]?.geometry.points;
}

test.each([
  outline,
  { ...outline, shape: "path", segments: outline.segments.map((segment) => ({ ...segment, kind: "line" as const })) },
] as const)("a reopened $shape rebuilds from both linked dimensions without changing the seeds", async (input) => {
  const opened = newOpen(design);
  let copy: ReturnType<typeof newOpen> | undefined;
  try {
    expect(await opened.run(add(input))).toEqual({ ok: true, value: [id] });
    const packed = await opened.pack();
    if (!packed) throw new Error("Missing sketch package");
    copy = newOpen(packed);
    await view(copy, 1, []);
    expect(points(copy)).toEqual(new Float32Array([0, 0, 0, 10, 0, 0, 10, 0, 0, 10, 4, 0, 10, 4, 0, 0, 4, 0]));
    expect(await copy.run(change("6 mm"))).toEqual({ ok: true, value: [] });
    await view(copy, 2, []);
    expect(points(copy)?.at(-2)).toBe(6);
    expect(await copy.run({ ...change("45 deg"), parameter: angle.id })).toEqual({ ok: true, value: [] });
    await view(copy, 3, []);
    expect(points(copy)).toEqual(new Float32Array([0, 0, 0, 10, 0, 0, 10, 0, 0, 4, 6, 0, 4, 6, 0, -6, 6, 0]));
    expect(copy.shown.state.design.steps[0]).toMatchObject({ version: 16, input });
  } finally {
    copy?.close();
    opened.close();
  }
});

test("a driven connector cannot be overwritten on rebuild; a compatible parameter recovers", async () => {
  const opened = newOpen(design);
  const [base, rise, top] = outline.segments;
  try {
    const input = { ...outline, segments: [base, { ...rise, driving: "length", length: "4 mm" }, top] } as const;
    expect(await opened.run(add(input))).toEqual({ ok: true, value: [id] });
    await view(opened, 2, []);
    expect(await opened.run(change("8 mm"))).toEqual({ ok: true, value: [] });
    await waitFor(() => expect(opened.shown.failures.get(id)).toEqual({ reason: "impossible", items: [] }));
    expect(await opened.run(change("4 mm"))).toEqual({ ok: true, value: [] });
    await view(opened, 4, []);
    expect(points(opened)?.at(-2)).toBe(4);
  } finally {
    opened.close();
  }
});

test("rectangle equality uses the evaluated master in the worker, not the other seed", async () => {
  const opened = newOpen(design);
  const input = {
    ...origin,
    shape: "rectangle",
    width: "gap",
    height: "1 mm",
    driving: "width",
    equalSides: "width",
  } as const;
  try {
    expect(await opened.run(add(input))).toEqual({ ok: true, value: [id] });
    await view(opened, 2, []);
    expect(points(opened)?.slice(9, 12)).toEqual(new Float32Array([4, 4, 0]));
    expect(await opened.run(change("7 mm"))).toEqual({ ok: true, value: [] });
    await view(opened, 3, []);
    expect(points(opened)?.slice(9, 12)).toEqual(new Float32Array([7, 7, 0]));
    expect(opened.shown.state.design.steps[0]).toMatchObject({ version: 16, input });
  } finally {
    opened.close();
  }
});

test("upgrading a legacy rectangle to equal sides is explicit and undo restores the independent extents", async () => {
  const input = { ...origin, width: "gap", height: "2 mm" };
  const old = { id, type: "sketch", version: 1, name: "Base", enabled: true, madeBy: "person", input } as const;
  const opened = newOpen({ ...design, steps: [old] });
  try {
    await view(opened, 1, []);
    expect(points(opened)?.slice(9, 12)).toEqual(new Float32Array([4, 2, 0]));
    const square = { ...input, shape: "rectangle", equalSides: "height" };
    const edit = { type: "step.change", step: id, version: 15, input: square };
    expect(await opened.run({ ...edit, input: { ...square, driving: "width" } })).toEqual({
      ok: false,
      refusal: { code: "invalid", field: "input.equalSides" },
    });
    expect(opened.shown.state.design.steps).toEqual([old]);
    expect(await opened.run(edit)).toEqual({ ok: true, value: [] });
    await view(opened, 2, []);
    expect(points(opened)?.slice(9, 12)).toEqual(new Float32Array([2, 2, 0]));
    opened.undo();
    await view(opened, 3, []);
    expect(opened.shown.state.design.steps).toEqual([old]);
    expect(points(opened)?.slice(9, 12)).toEqual(new Float32Array([4, 2, 0]));
  } finally {
    opened.close();
  }
});
