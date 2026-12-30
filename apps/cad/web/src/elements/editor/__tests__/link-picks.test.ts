import { expect, test } from "bun:test";
import { EMPTY_DESIGN } from "../../../design/design";
import { readSketch, type SketchInput } from "../../../sketch/sketch";
import { compatible, type LinkPick, linkPicks, pickLink, pickPosition, tangentSide } from "../link-picks";
import { outlineOf } from "../offset-draft";

const origin = { plane: "xy", x: "0 mm", y: "0 mm" } as const;
const circle = { ...origin, shape: "circle", y: "6 mm", diameter: "8 mm" } as const;
const base = { id: "base", length: "20 mm", angle: "0 deg" };
const rise = { id: "rise", length: "10 mm", angle: "90 deg" };
const chain = { ...origin, shape: "line", segments: [base, rise] } as const;
const bend = { kind: "arc", id: "bend", radius: "5 mm", start: "-90 deg", sweep: "90 deg" } as const;
const path = {
  ...origin,
  shape: "path",
  segments: [{ kind: "line", ...base }, bend, { kind: "line", ...rise }],
} as const;
const rectangle = { ...origin, shape: "rectangle", width: "20 mm", height: "10 mm" } as const;
const earlier = { id: "s_plate", name: "Sketch 1" };

function picks(input: SketchInput, step?: typeof earlier) {
  const shape = readSketch(input, EMPTY_DESIGN);
  const curves = shape && outlineOf(shape);
  if (!curves) throw new Error("Invalid sketch fixture");
  return linkPicks(input, curves, step);
}

function target(choices: readonly LinkPick[], item: string, point?: LinkPick["point"]) {
  const pick = choices.find((choice) => choice.curve.item === item && choice.point === point);
  if (!pick) throw new Error(`Missing pick for ${item} ${point ?? "curve"}`);
  return pick;
}

test("the circle rim and center are distinct targets at any zoom", () => {
  const choices = picks(circle);
  const rim = target(choices, "rim");
  const center = target(choices, "rim", "center");
  expect(choices.map(({ label }) => label)).toEqual(["Circle", "Circle center"]);
  expect(pickPosition(rim)).toBeUndefined();
  expect(pickPosition(center)).toEqual([0, 6]);
  expect(pickLink(choices, [0, 6], 8)).toBe(center);
  expect(pickLink(choices, [5, 6], 9)).toBe(rim);
  expect(pickLink(choices, [5, 6], 10)).toBeUndefined();
  expect(pickLink(choices, [4, 6], 0)).toBeUndefined();
  expect(pickLink(choices, [4, 6], -1)).toBeUndefined();
});

test("a mixed path names authored items and offers each shared vertex once", () => {
  const choices = picks(path);
  expect(choices.map(({ curve, label, point }) => [curve.item, point, label])).toEqual([
    ["base", undefined, "Line 1"],
    ["base", "start", "Line 1 start"],
    ["base", "end", "Line 1 end"],
    ["bend", undefined, "Arc 1"],
    ["bend", "end", "Arc 1 end"],
    ["bend", "center", "Arc 1 center"],
    ["rise", undefined, "Line 3"],
    ["rise", "end", "Line 3 end"],
  ]);
  const points = choices.filter((pick) => pick.point);
  expect(points.map(pickPosition)).toEqual([
    [0, 0],
    [20, 0],
    [25, 5],
    [20, 5],
    [25, 15],
  ]);
  expect(pickLink(points, [20, 0.5], 8)).toBe(target(points, "base", "end"));
  const arc = target(choices, "bend");
  expect(pickLink([arc], [23, 1], 10)).toBe(arc);
  expect(pickLink([arc], [17, 9], 10)).toBeUndefined();
});

test("a rounded chain keeps visible lines, but neither the fillet nor its trim points", () => {
  const choices = picks({ ...chain, rounds: [{ id: "fillet", after: "base", radius: "4 mm" }] });
  expect(choices.map(({ curve, point }) => [curve.item, point])).toEqual([
    ["base", undefined],
    ["base", "start"],
    ["rise", undefined],
    ["rise", "end"],
  ]);
  expect(pickLink(choices, [16, 0], 10)).toBe(target(choices, "base"));
  expect(pickLink(choices, [20, 0], 10)).toBeUndefined();
  expect(pickLink(choices, [18.4, 0.8], 10)).toBeUndefined();
});

test("adding a closing edge leaves both authored ends but cannot add a pick", () => {
  const choices = picks({ ...chain, close: "join" });
  expect(choices.map(({ curve, point }) => [curve.item, point])).toEqual([
    ["base", undefined],
    ["base", "start"],
    ["base", "end"],
    ["rise", undefined],
    ["rise", "end"],
  ]);
  expect(pickLink(choices, [10, 5], 5)).toBeUndefined();
  const rounded = picks({ ...chain, close: "join", rounds: [{ id: "fillet", after: "join", radius: "1 mm" }] });
  expect(rounded.filter((pick) => pick.point).map(pickPosition)).toEqual([
    [20, 0],
    [20, 10],
  ]);
});

test("coincident open ends are ambiguous until closed as a shared seam", () => {
  const loop = {
    ...chain,
    segments: [base, rise, { ...base, id: "back", angle: "180 deg" }, { ...rise, id: "down", angle: "-90 deg" }],
  };
  const open = picks(loop).filter((pick) => pick.point);
  expect(pickLink(open, [0, 0], 4)).toBe("ambiguous");
  const closed = picks({ ...loop, close: "join" }).filter((pick) => pick.point);
  expect(pickLink(closed, [0, 0], 4)).toBe(target(closed, "base", "start"));
});

test("only a fixed rectangle offers its authored sides and unrounded corners", () => {
  expect(picks(rectangle)).toEqual([]);
  const choices = picks({ ...rectangle, rounds: [{ id: "fillet", after: "left", radius: "2 mm" }] }, earlier);
  expect(choices.map(({ curve, step, label }) => [step, curve.item, label])).toEqual([
    ["s_plate", "front", "Sketch 1 · Line 1"],
    ["s_plate", "front", "Sketch 1 · Line 1 end"],
    ["s_plate", "right", "Sketch 1 · Line 2"],
    ["s_plate", "right", "Sketch 1 · Line 2 end"],
    ["s_plate", "back", "Sketch 1 · Line 3"],
    ["s_plate", "back", "Sketch 1 · Line 3 end"],
    ["s_plate", "left", "Sketch 1 · Line 4"],
  ]);
});

test("derived shapes and moving paths containing a Bézier offer no picks", () => {
  const slot = { ...origin, shape: "slot", width: "4 mm", spacing: "10 mm", angle: "0 deg" } as const;
  const polygon = { ...origin, shape: "polygon", radius: "5 mm", sides: "4", angle: "0 deg" } as const;
  for (const input of [slot, polygon]) {
    expect(picks(input)).toEqual([]);
    expect(picks(input, earlier)).toEqual([]);
  }
  const bezier = {
    id: "curve",
    kind: "bezier",
    startHandleX: "1 mm",
    startHandleY: "4 mm",
    endHandleX: "6 mm",
    endHandleY: "3 mm",
    endX: "8 mm",
    endY: "0 mm",
  } as const;
  const mixed = { ...path, segments: [bezier, bend] };
  expect(picks(mixed)).toEqual([]);
  expect(picks(mixed, earlier).map(({ curve, point }) => [curve.item, point])).toEqual([
    ["bend", undefined],
    ["bend", "start"],
    ["bend", "end"],
    ["bend", "center"],
  ]);
});

test("a tied hit never depends on order, and a closer hit resolves the choice", () => {
  const edges = picks(chain).filter((pick) => !pick.point);
  expect(pickLink(edges, [20, 0], 5)).toBe("ambiguous");
  expect(pickLink(edges, [19.9, 0], 5)).toBe("ambiguous");
  expect(pickLink(edges.toReversed(), [19, 1], 5)).toBe("ambiguous");
  expect(pickLink(edges, [19, 0], 5)).toBe(target(edges, "base"));
  expect(pickLink(edges, [20, 1], 5)).toBe(target(edges, "rise"));
  const centers = [target(picks(circle), "rim", "center"), target(picks(circle, earlier), "rim", "center")];
  expect(pickLink(centers, [0, 6], 8)).toBe("ambiguous");
});

const line = target(picks(chain), "base");
const end = target(picks(chain), "base", "end");
const arc = target(picks(path, earlier), "bend");
const rim = target(picks(circle), "rim");
const center = target(picks(circle), "rim", "center");
const side = target(picks(rectangle, earlier), "back");

test("tangency needs a round curve and another line or round curve, never a point", () => {
  expect(compatible("tangent", line, arc)).toBe(true);
  expect(compatible("tangent", rim, side)).toBe(true);
  expect(compatible("tangent", rim, arc)).toBe(true);
  expect(compatible("tangent", line, side)).toBe(false);
  expect(compatible("tangent", center, arc)).toBe(false);
  expect(compatible("tangent", rim, end)).toBe(false);
});

test("concentric and equal radius require two round curves, not their centers", () => {
  for (const kind of ["concentric", "equalRadius"] as const) {
    expect(compatible(kind, rim, arc)).toBe(true);
    expect(compatible(kind, rim, target(picks(circle, earlier), "rim"))).toBe(true);
    expect(compatible(kind, line, arc)).toBe(false);
    expect(compatible(kind, rim, side)).toBe(false);
    expect(compatible(kind, center, arc)).toBe(false);
  }
});

test("touching and symmetry take point pairs while midpoint takes a point then a line", () => {
  for (const kind of ["touching", "symmetric"] as const) {
    expect(compatible(kind, end, center)).toBe(true);
    expect(compatible(kind, line, center)).toBe(false);
    expect(compatible(kind, end, rim)).toBe(false);
  }
  expect(compatible("midpoint", center, side)).toBe(true);
  expect(compatible("midpoint", line, center)).toBe(false);
  expect(compatible("midpoint", end, arc)).toBe(false);
  expect(compatible("midpoint", center, end)).toBe(false);
});

test("the tangent side follows line direction rather than pick order and refuses an indeterminate side", () => {
  expect(tangentSide(line, arc)).toBe("left");
  expect(tangentSide(rim, line)).toBe("left");
  expect(tangentSide(rim, side)).toBe("left");
  expect(tangentSide(target(picks(chain), "rise"), arc)).toBeUndefined();
  expect(tangentSide(rim, arc)).toBeUndefined();
  expect(tangentSide(line, side)).toBeUndefined();
  expect(tangentSide(line, center)).toBeUndefined();
  const right = target(picks({ ...circle, x: "25 mm", y: "-3 mm" }), "rim");
  expect(tangentSide(line, right)).toBe("right");
  expect(tangentSide(right, line)).toBe("right");
});
