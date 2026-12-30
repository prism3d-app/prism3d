import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import { EMPTY_DESIGN, type Step } from "../../design/design";
import { freshStorage } from "../../drafts/__tests__/fresh";
import { readSketch } from "../../sketch/sketch";
import { newOpen, plate, profile, view } from "./cut-fixture";

beforeEach(freshStorage);

const origin = { plane: "xy", x: "0 mm", y: "0 mm" } as const;
const size = { id: "p_size", name: "size", kind: "length", value: "6 mm", note: "" } as const;
const base = { ...origin, shape: "circle", x: "5 mm", diameter: "size" } as const;
const step = (input: Step["input"], id = "s_base", version = 16): Step => ({
  id,
  input,
  version,
  name: "Outline",
  enabled: true,
  madeBy: "person",
  type: "sketch",
});
const design = { ...EMPTY_DESIGN, parameters: [size], steps: [step(base, "s_base", 2)] };
const target = { kind: "item", step: "s_base", item: "rim" } as const;
const leg = { id: "base", length: " 10 mm ", angle: "0 deg", axis: "horizontal" } as const;
const line = { ...origin, y: "1 mm", shape: "line", segments: [leg] } as const;
const tangent = { kind: "tangent", item: "base", target, side: "left" } as const;
const input = { ...line, links: [tangent] };
const id = "s_next";
const add = { type: "step.add", id, name: "Tangent", step: "sketch", input };
const change = (value: string) => ({ type: "parameter.change", parameter: size.id, value });

function outline(open: ReturnType<typeof newOpen>) {
  return open.sketches.visible(open.shown.state.design.steps).at(-1)?.geometry.points;
}

test("native commands enforce reference order, source use and the v16 upgrade", async () => {
  const old = step(line, id, 15);
  const opened = newOpen({ ...design, steps: [...design.steps, old] });
  const edit = { type: "step.change", step: id, input };
  const field = "input.links.0.target";
  try {
    expect(await opened.run(edit)).toEqual({ ok: false, refusal: { code: "invalid", field: "input.links" } });
    expect(await opened.run({ ...add, id: "s_test", before: "s_base" })).toEqual({
      ok: false,
      refusal: { code: "order", field, step: "s_base" },
    });
    const missing = { ...tangent, target: { ...target, step: "s_gone" } };
    expect(await opened.run({ ...edit, version: 16, input: { ...line, links: [missing] } })).toEqual({
      ok: false,
      refusal: { code: "not-found", field },
    });
    expect(await opened.run({ ...edit, version: 16 })).toEqual({ ok: true, value: [] });
    await view(opened, 2, []);
    expect(await opened.run({ type: "step.remove", step: "s_base" })).toEqual({
      ok: false,
      refusal: { code: "in-use", steps: [id], parameters: [] },
    });
    opened.undo();
    await view(opened, 3, []);
    expect(opened.shown.state.design.steps[1]).toEqual(old);
    expect(outline(opened)).toEqual(new Float32Array([0, 1, 0, 10, 1, 0]));
  } finally {
    opened.close();
  }
});

test("symmetry follows the common center of concentric sketches and the current construction axis", async () => {
  const inner = { ...base, x: "20 mm", diameter: "2 mm", links: [{ kind: "concentric", item: "rim", target }] };
  const construction = [{ id: "axis", startX: "size", startY: "1 mm", endX: "size", endY: "2 mm" }];
  const mirror = {
    kind: "symmetric",
    axis: "axis",
    point: "start",
    targetPoint: "center",
    item: "base",
    target: { ...target, step: "s_inner" },
  };
  const opened = newOpen({ ...design, steps: [...design.steps, step(inner, "s_inner")] });
  try {
    expect(await opened.run({ ...add, input: { ...line, links: [mirror], construction } })).toEqual({
      ok: true,
      value: [id],
    });
    await view(opened, 2, []);
    expect(outline(opened)).toEqual(new Float32Array([7, 0, 0, 17, 0, 0]));
    expect(await opened.run(change("9 mm"))).toEqual({ ok: true, value: [] });
    await view(opened, 3, []);
    expect(outline(opened)).toEqual(new Float32Array([13, 0, 0, 23, 0, 0]));
  } finally {
    opened.close();
  }
});

test("reopening and undoing a parameter change recalculate the tangent without rewriting its seed", async () => {
  const opened = newOpen(design);
  let copy: ReturnType<typeof newOpen> | undefined;
  try {
    expect(await opened.run(add)).toEqual({ ok: true, value: [id] });
    const packed = await opened.pack();
    if (!packed) throw new Error("Missing design package");
    copy = newOpen(packed);
    await view(copy, 1, []);
    expect(outline(copy)).toEqual(new Float32Array([0, -3, 0, 10, -3, 0]));
    expect(await copy.run(change("10 mm"))).toEqual({ ok: true, value: [] });
    await view(copy, 2, []);
    expect(outline(copy)).toEqual(new Float32Array([0, -5, 0, 10, -5, 0]));
    expect(copy.shown.state.design.steps[1]).toMatchObject({ version: 16, input });
    copy.undo();
    await view(copy, 3, []);
    expect(outline(copy)).toEqual(new Float32Array([0, -3, 0, 10, -3, 0]));
  } finally {
    copy?.close();
    opened.close();
  }
});

test("a missing item names its link and recovers after repairing the earlier sketch", async () => {
  const opened = newOpen(design);
  try {
    expect(await opened.run(add)).toEqual({ ok: true, value: [id] });
    await view(opened, 2, []);
    const edit = { type: "step.change", step: target.step, version: 16, input: line };
    expect(await opened.run(edit)).toEqual({ ok: true, value: [] });
    await waitFor(() =>
      expect(opened.shown.failures.get(id)).toEqual({ reason: "missing", field: "input.links.0.target" }),
    );
    expect(outline(opened)).toEqual(new Float32Array([0, -3, 0, 10, -3, 0]));
    opened.undo();
    await view(opened, 4, []);
    expect(outline(opened)).toEqual(new Float32Array([0, -3, 0, 10, -3, 0]));
  } finally {
    opened.close();
  }
});

test("an item reference to a non-sketch step names the precise failed target rather than all inputs", async () => {
  const opened = newOpen({ ...design, steps: [profile("s_base", 0, 0, 4, 4), plate] });
  const wrong = { ...tangent, target: { ...target, step: plate.id } };
  try {
    expect(await opened.run({ ...add, input: { ...line, links: [wrong] } })).toEqual({ ok: true, value: [id] });
    await waitFor(() =>
      expect(opened.shown.failures.get(id)).toEqual({ reason: "missing", field: "input.links.0.target" }),
    );
  } finally {
    opened.close();
  }
});

test("incompatible point and tangent links name the constrained item; removing one recovers", async () => {
  const opened = newOpen(design);
  const touch = { kind: "touching", item: "base", target, point: "start", targetPoint: "center" };
  try {
    expect(await opened.run({ ...add, input: { ...line, links: [tangent, touch] } })).toEqual({
      ok: true,
      value: [id],
    });
    await waitFor(() => expect(opened.shown.failures.get(id)).toEqual({ reason: "impossible", items: ["base"] }));
    expect(await opened.run({ type: "step.change", step: id, input })).toEqual({ ok: true, value: [] });
    await view(opened, 3, []);
    expect(outline(opened)).toEqual(new Float32Array([0, -3, 0, 10, -3, 0]));
  } finally {
    opened.close();
  }
});

test("worker follows rounded, relation-adjusted geometry and the equal radius of an earlier arc", async () => {
  const moving = {
    ...line,
    segments: [leg, { id: "rise", length: "2 mm", angle: "70 deg" }],
    relations: [{ kind: "perpendicular", first: "base", second: "rise" }],
    rounds: [{ after: "base", id: "join", radius: "1 mm" }],
    links: [tangent],
  };
  const bend = { kind: "arc", id: "bend", start: "0 deg", sweep: "90 deg", radius: "2 mm" };
  const arc = {
    ...origin,
    shape: "path",
    segments: [bend],
    links: [
      { item: "bend", kind: "equalRadius", target },
      { item: "bend", kind: "midpoint", target: { ...target, step: id, item: "base" }, point: "center" },
    ],
  };
  const touch = {
    item: "base",
    kind: "touching",
    point: "start",
    targetPoint: "end",
    target: { ...target, step: "s_bend", item: "bend" },
  } as const;
  const prior = { ...design, steps: [...design.steps, step(moving, id), step(arc, "s_bend")] };
  const opened = newOpen(prior);
  try {
    const last = { ...line, links: [touch] };
    expect(readSketch(last, prior)).toMatchObject({ x: 4.5, y: 0 });
    expect(await opened.run({ ...add, id: "s_last", input: last })).toEqual({ ok: true, value: ["s_last"] });
    await view(opened, 2, []);
    expect(outline(opened)).toEqual(new Float32Array([4.5, 0, 0, 14.5, 0, 0]));
  } finally {
    opened.close();
  }
});

const rectangle = { ...origin, shape: "rectangle", width: "4 mm", height: "3 mm" };
const midpoint = { kind: "midpoint", point: "start", item: "base" } as const;
test.each([
  [{ ...line, close: "join" }, "join"],
  [{ ...rectangle, rounds: [{ after: "front", id: "join", radius: "1 mm" }] }, "join"],
  [{ ...origin, shape: "polygon", sides: "4", radius: "5 mm", angle: "0 deg" }, "side_1"],
  [{ ...origin, shape: "slot", width: "2 mm", spacing: "5 mm", angle: "0 deg" }, "side_a"],
] as const)("generated items in %j cannot become stable references", async (earlier, item) => {
  const prior = { ...design, steps: [step(earlier)] };
  const opened = newOpen(prior);
  try {
    const last = { ...line, links: [{ ...midpoint, target: { ...target, item } }] };
    expect(readSketch(last, prior)).toBeUndefined();
    expect(await opened.run({ ...add, input: last })).toEqual({ ok: true, value: [id] });
    await waitFor(() =>
      expect(opened.shown.failures.get(id)).toEqual({ reason: "missing", field: "input.links.0.target" }),
    );
  } finally {
    opened.close();
  }
});
