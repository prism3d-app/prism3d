import { afterAll, expect, test } from "bun:test";
import { type Design, EMPTY_DESIGN } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { dimensionTargets, nearestDimension, resizeDimension } from "../dimension-draft";
import { blankLineFields, type LineDraft } from "../line-draft";
import type { PathDraft } from "../path-draft";
import type { Drawing } from "../sketch-mode";
import type { Draft, SketchDraft } from "../sketch-workspace";

const design: Design = {
  ...EMPTY_DESIGN,
  parameters: [
    { id: "p_span", name: "span", kind: "length", value: "12 mm", note: "" },
    { id: "p_turn", name: "turn", kind: "angle", value: "30 deg", note: "" },
  ],
};
const open = new OpenDesign("Plate", design, {}, () => new LocalWorker());
afterAll(() => open.close());
const sheet: SketchDraft = { open, base: open.shown.state, area: [-50, -50, 100, 100] };
const origin = { plane: "xy", x: "0 mm", y: "0 mm" } as const;
const plate = { ...origin, shape: "rectangle", width: "span * 2", height: "10", driving: "width" } as const;
const rectangle: Draft = { ...sheet, phase: "draw", input: plate };
const circle = {
  ...sheet,
  phase: "draw",
  placed: true,
  input: { ...origin, shape: "circle", x: "span / 2", diameter: "2 cm" },
} satisfies Draft;
const floor = { kind: "line", id: "floor", length: "10 mm", angle: "0 deg" } as const;
const wall = { ...floor, id: "wall", angle: "90 deg" };
const base = { id: "base", length: "span", angle: "0 deg", axis: "horizontal" } as const;
const rise = { id: "rise", length: "10 mm", angle: "90 deg" };
const line: LineDraft = {
  ...sheet,
  phase: "line",
  fields: blankLineFields,
  input: { ...origin, shape: "line", segments: [base, rise] },
};
const bend = { kind: "arc", id: "bend", radius: "5 mm", start: "-90 deg", sweep: "90 deg" } as const;
const end = { ...bend, id: "end", radius: "span / 6", start: "0 deg" };
const path: PathDraft = {
  ...sheet,
  phase: "path",
  tool: "arc",
  fields: {},
  input: {
    ...origin,
    shape: "path",
    segments: [floor, wall, bend, end],
    rounds: [{ id: "fillet", after: "floor", radius: "2 mm" }],
  },
};

function target(draft: Drawing, item: string) {
  const found = dimensionTargets(draft).find(({ curve }) => curve.item === item);
  if (!found) throw new Error(`Missing dimension for ${item}`);
  return found;
}

test("opposite edges drive the same extent, and picking uses the closest edge within screen reach", () => {
  const targets = dimensionTargets(rectangle);
  expect(targets.map(({ curve, field, mm }) => [curve.item, field, mm])).toEqual([
    ["front", "width", 24],
    ["right", "height", 10],
    ["back", "width", 24],
    ["left", "height", 10],
  ]);
  expect(nearestDimension(targets, [23.5, 1], 5)?.curve.item).toBe("right");
  expect(nearestDimension(targets, [12, 12], 4)?.curve.item).toBe("back");
  expect(nearestDimension(targets, [12, 12], 6)).toBeUndefined();
  expect(nearestDimension(targets, [-1, 5], 5)?.curve.item).toBe("left");
  expect(nearestDimension(targets, [12, 1], 0)).toBeUndefined();
});

test("a rounded corner trims the pickable line, not the width, and must still fit after resizing", () => {
  const input = { ...plate, rounds: [{ id: "fillet", after: "front", radius: "4 mm" }] };
  const draft = { ...rectangle, input };
  const bottom = target(draft, "front");
  expect(bottom).toMatchObject({ curve: { from: [0, 0], to: [20, 0] }, source: "span * 2", mm: 24 });
  expect(nearestDimension(dimensionTargets(draft), [24, 0], 10)).toBeUndefined();
  expect(resizeDimension(draft, bottom, "4")).toBeUndefined();
  expect(resizeDimension(draft, bottom, "8")?.input).toEqual({ ...input, width: "8 mm" });
});

test("linking the other side keeps the anchor and both expressions; unlinking only replaces one", () => {
  const input = { ...plate, anchor: "origin" } as const;
  const draft = { ...rectangle, input };
  const left = target(draft, "left");
  expect(resizeDimension(draft, left, "turn")).toBeUndefined();
  const linked = resizeDimension(draft, left, "span");
  if (!linked) throw new Error("Expected a linked height");
  expect(linked.input).toEqual({ ...input, height: "span", driving: "both" });
  expect(target(linked, "right")).toMatchObject({ source: "span", mm: 12 });
  const independent = resizeDimension(linked, target(linked, "back"), "3 cm");
  expect(independent?.input).toEqual({ ...input, width: "3 cm", height: "span", driving: "both" });
  expect(draft.input.height).toBe("10");
});

test("a parameter rebuild changes the linked height without changing the independent width", () => {
  const draft = { ...rectangle, input: { ...plate, width: "18 mm" } };
  const linked = resizeDimension(draft, target(draft, "right"), "span");
  if (!linked) throw new Error("Expected a linked height");
  const parameters = design.parameters.map((item) => (item.name === "span" ? { ...item, value: "16 mm" } : item));
  const rebuilt = { ...linked, base: { number: 2, design: { ...design, parameters } } };
  expect(target(rebuilt, "back")).toMatchObject({ source: "18 mm", mm: 18 });
  expect(target(rebuilt, "left")).toMatchObject({ source: "span", mm: 16 });
});

test("the rim edits diameter in design units without rewriting the center formula", () => {
  const draft = { ...circle, base: { number: 1, design: { ...design, units: "in" } } } as const;
  const rim = target(draft, "rim");
  expect(rim).toMatchObject({ field: "diameter", source: "2 cm", mm: 20, curve: { centre: [6, 0], radius: 10 } });
  expect(nearestDimension([rim], [6, 0], 5)).toBeUndefined();
  expect(nearestDimension([rim], [6, -10], 5)).toBe(rim);
  const changed = resizeDimension(draft, rim, " 2 ");
  if (!changed) throw new Error("Expected a resized circle");
  expect(changed.input).toEqual({ ...circle.input, diameter: "2 in" });
  expect(target(changed, "rim").mm).toBe(50.8);
});

test("invalid or incompatible lengths leave the circle available for a new link", () => {
  const rim = target(circle, "rim");
  for (const value of ["", "turn", "45 deg", "missing", "span +", "-2", "0 mm"]) {
    expect(resizeDimension(circle, rim, value)).toBeUndefined();
  }
  expect(resizeDimension(circle, rim, "span / 2")?.input).toEqual({ ...circle.input, diameter: "span / 2" });
  expect(resizeDimension(rectangle, rim, "12")).toBeUndefined();
});

test("a rounded line picks only the visible edge but edits its full length in design units", () => {
  const input = { ...line.input, rounds: [{ id: "corner", after: "base", radius: "3 mm" }] };
  const draft: LineDraft = { ...line, input, base: { number: 1, design: { ...design, units: "in" } }, hover: [20, 10] };
  const targets = dimensionTargets(draft);
  expect(targets.map(({ label, field, source, mm }) => [label, field, source, mm])).toEqual([
    ["Line 1", "length", "span", 12],
    ["Line 2", "length", "10 mm", 10],
  ]);
  expect(nearestDimension(targets, [12, 0], 10)).toBeUndefined();
  const edge = nearestDimension(targets, [4, 0], 10);
  if (!edge) throw new Error("Expected a straight edge");
  expect(edge.curve).toMatchObject({ from: [0, 0], to: [9, 0] });
  for (const value of ["turn", "span +", "-1", "0", "3 mm"]) {
    expect(resizeDimension(draft, edge, value)).toBeUndefined();
  }
  const changed = resizeDimension(draft, edge, " 1 ");
  if (changed?.phase !== "line") throw new Error("Expected a resized line");
  expect(changed.hover).toBeUndefined();
  expect(changed.input).toEqual({ ...input, segments: [{ ...base, driving: "length", length: "1 in" }, rise] });
  expect(target(changed, "rise").curve).toMatchObject({ from: [25.4, 3], to: [25.4, 10] });
  expect(draft.input.segments[0]?.length).toBe("span");
});

test("a generated closing line cannot be picked and a resize cannot cross the base", () => {
  const back = { id: "back", length: "6 mm", angle: "180 deg" };
  const drop = { id: "drop", length: "4 mm", angle: "-90 deg" };
  const input = { ...line.input, close: "join", segments: [base, rise, back, drop] };
  const draft = { ...line, input };
  expect(nearestDimension(dimensionTargets(draft), [3, 3], 10)).toBeUndefined();
  const edge = target(draft, "drop");
  expect(resizeDimension(draft, edge, "11")).toBeUndefined();
  const fixed = resizeDimension(draft, edge, "6");
  if (!fixed) throw new Error("Expected a usable loop");
  expect(target(fixed, "drop").curve).toMatchObject({ from: [6, 10], to: [6, 4] });
});

test("rounded path picks retain full lengths and only authored arcs have radius targets", () => {
  const targets = dimensionTargets(path);
  expect(targets.map(({ curve, field, source, mm }) => [curve.item, field, source, mm])).toEqual([
    ["floor", "length", "10 mm", 10],
    ["wall", "length", "10 mm", 10],
    ["bend", "radius", "5 mm", 5],
    ["end", "radius", "span / 6", 2],
  ]);
  expect(nearestDimension(targets, [10, 0], 10)).toBeUndefined();
  expect(nearestDimension(targets, [5, 15], 10)).toBeUndefined();
  const picked = nearestDimension(targets, [13, 17], 10);
  if (!picked) throw new Error("Expected the second arc");
  expect(resizeDimension(path, picked, "turn")).toBeUndefined();
  expect(resizeDimension(path, picked, "span / 4")?.input).toEqual({
    ...path.input,
    segments: [floor, wall, bend, { ...end, radius: "span / 4" }],
  });
});

test("a mixed path numbers lines by position and keeps a driving angle when linking and replacing length", () => {
  const slant = { ...wall, angle: "turn * 2", driving: "angle" } as const;
  const input = { ...origin, shape: "path", segments: [floor, bend, slant] } as const;
  const draft: PathDraft = { ...path, input, hover: [8, 6], fields: { radius: "" } };
  const edge = target(draft, "wall");
  expect(edge.label).toBe("Line 3");
  const linked = resizeDimension(draft, edge, "span / 2");
  if (linked?.phase !== "path") throw new Error("Expected a linked path");
  expect(linked.hover).toBeUndefined();
  const driven = { ...slant, driving: "both", length: "span / 2" } as const;
  expect(linked.input.segments).toEqual([floor, bend, driven]);
  const linkedEdge = target(linked, "wall");
  expect(linkedEdge.mm).toBeCloseTo(6);
  expect(resizeDimension(linked, linkedEdge, "2 cm")?.input).toEqual({
    ...input,
    segments: [floor, bend, { ...driven, length: "2 cm" }],
  });
});

test("shrinking a semicircle cannot bring a return line across the base of a closed path", () => {
  const loop = (radius: string): PathDraft => ({
    ...path,
    input: {
      ...origin,
      shape: "path",
      close: "join",
      segments: [
        floor,
        { ...bend, radius, sweep: "180 deg" },
        { ...floor, id: "back", angle: "180 deg", length: "5 mm" },
        { ...wall, angle: "-90 deg", length: "6 mm" },
      ],
    },
  });
  const draft = loop("5 mm");
  const arc = target(draft, "bend");
  expect(resizeDimension(draft, arc, "2")).toBeUndefined();
  expect(dimensionTargets(loop("2 mm"))).toEqual([]);
  expect(resizeDimension(draft, arc, "4")?.input).toEqual(loop("4 mm").input);
});

test("unfinished or invalid geometry cannot be resized even with a previously picked target", () => {
  const side = target(rectangle, "front");
  const sizing: readonly Draft[] = [
    { ...rectangle, pending: true },
    { ...rectangle, first: [1, 2] },
    { ...rectangle, moving: plate },
    { ...rectangle, input: { ...plate, width: "missing" } },
    { ...rectangle, input: { ...plate, anchor: "origin", x: "1 mm" } },
  ];
  for (const draft of sizing) {
    expect(dimensionTargets(draft)).toEqual([]);
    expect(resizeDimension(draft, side, "8")).toBeUndefined();
  }
  expect(dimensionTargets({ ...circle, placed: false })).toEqual([]);
  expect(dimensionTargets({ ...circle, first: [2, 3] })).toEqual([]);
  expect(dimensionTargets({ ...path, edit: "bend" })).toEqual([]);
  expect(dimensionTargets({ ...path, fields: { length: "4" } })).toEqual([]);
  expect(dimensionTargets({ ...path, radial: true })).toEqual([]);
  expect(dimensionTargets({ ...path, issue: "Unplaced segment" })).toEqual([]);
  const edge = target(line, "rise");
  for (const fields of [
    { length: "4", angle: "" },
    { length: "", angle: "turn" },
  ]) {
    const placing = { ...line, fields, hover: [2, 3] } as const;
    expect(dimensionTargets(placing)).toEqual([]);
    expect(resizeDimension(placing, edge, "8")).toBeUndefined();
  }
});

test("a slot’s derived semicircles and straight sides have no editable dimension", () => {
  const input = { ...origin, shape: "slot", angle: "0", spacing: "10", width: "4" } as const;
  expect(dimensionTargets({ ...circle, input })).toEqual([]);
});
