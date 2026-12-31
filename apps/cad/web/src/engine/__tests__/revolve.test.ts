import { expect, test } from "bun:test";
import { arcCurve } from "../arc";
import { EngineFailure, type Profile, type StraightEdge } from "../engine";
import { circle, engine, rectangle } from "./model";

const ring = rectangle({ x: 5, y: 2, width: 3, depth: 4 });
const axis: StraightEdge = { kind: "line", from: [0, 1, 0], to: [0, 3, 0] };
const names = ["side/back", "side/front", "side/left", "side/right"];

test.each([90, 360])("revolves an offset profile by %i° and names the exact faces", (angle) => {
  const body = engine.revolve("s_sweep", ring, axis, angle);
  try {
    expect(engine.volume(body)).toBeCloseTo(Math.PI * 156 * (angle / 360), 6);
    const expectedSize = angle === 360 ? [16, 4, 16] : [8, 4, 8];
    const size = engine.bodySize(body);
    if (!size) throw new Error("Expected a measurable solid");
    for (const [i, value] of size.entries()) expect(value).toBeCloseTo(expectedSize[i] ?? 0, 5);
    const expected = angle === 360 ? names : ["end", ...names, "start"];
    expect(
      engine
        .topology(body)
        .faces.flatMap(({ names }) => names)
        .sort(),
    ).toEqual(expected.map((name) => `s_sweep/${name}`));
    if (angle === 90) expect(engine.centre(body)[2]).toBeLessThan(0);
  } finally {
    engine.release(body);
  }
});

test("preserves the selected direction on a translated sketch plane", () => {
  const profile = { ...ring, offset: 7 };
  const backwards = { ...axis, from: [0, 3, 7], to: [0, 1, 7] } satisfies StraightEdge;
  const body = engine.revolve("s_sweep", profile, backwards, 90);
  try {
    expect(engine.centre(body)[2]).toBeGreaterThan(7);
    expect(engine.volume(body)).toBeCloseTo(39 * Math.PI, 6);
  } finally {
    engine.release(body);
  }
});

test("sweeps around a named direction in the sketch's own tilted frame", () => {
  const profile: Profile = {
    ...ring,
    frame: { origin: [20, -10, 5], right: [0, 0, -1], up: [0, 1, 0], normal: [1, 0, 0] },
  };
  const moving: StraightEdge = { kind: "line", from: [20, -9, 5], to: [20, -7, 5] };
  const body = engine.revolve("s_sweep", profile, moving, 90);
  try {
    expect(engine.volume(body)).toBeCloseTo(39 * Math.PI, 6);
    expect(engine.centre(body)[0]).toBeLessThan(20);
  } finally {
    engine.release(body);
  }
});

test("a profile edge lying on the axis creates a cylinder without a phantom wall", () => {
  const body = engine.revolve("s_sweep", ring, { kind: "line", from: [5, 0, 0], to: [5, 1, 0] }, 360);
  try {
    expect(engine.volume(body)).toBeCloseTo(36 * Math.PI, 6);
    expect(
      engine
        .topology(body)
        .faces.flatMap(({ names }) => names)
        .sort(),
    ).toEqual(["s_sweep/side/back", "s_sweep/side/front", "s_sweep/side/right"]);
  } finally {
    engine.release(body);
  }
});

test("refuses invalid angles, an out-of-plane or zero axis, and an open profile", () => {
  for (const angle of [0, -1, 361, Infinity, Number.NaN]) {
    expect(() => engine.revolve("s_sweep", ring, axis, angle)).toThrow(EngineFailure);
  }
  for (const to of [axis.from, [0, 3, 1] as const, [0, Infinity, 0] as const]) {
    expect(() => engine.revolve("s_sweep", ring, { ...axis, to }, 90)).toThrow(EngineFailure);
  }
  expect(() => engine.revolve("s_sweep", { ...ring, open: true }, axis, 90)).toThrow(EngineFailure);
});

test("rejects crossings inside circles, arcs and Béziers, not just line endpoints", () => {
  const arc = arcCurve("arc", [2, 0], 3, 90, 180);
  if (!arc) throw new Error("Invalid test arc");
  const chord = { kind: "line", item: "chord", from: arc.to, to: arc.from } as const;
  const bend = {
    kind: "bezier",
    item: "bend",
    from: [2, 3],
    to: [2, -3],
    handles: [
      [-2, 3],
      [-2, -3],
    ],
  } as const;
  const profiles: Profile[] = [
    { ...ring, curves: [arc, chord] },
    { ...ring, curves: [bend, chord] },
    circle(2, 0, 3),
    rectangle({ x: -1, y: 2, width: 3, depth: 4 }),
  ];
  for (const profile of profiles) expect(() => engine.revolve("s_sweep", profile, axis, 90)).toThrow(EngineFailure);
});

test("uses the exact Bézier even when a control point crosses the axis", () => {
  const curve = {
    kind: "bezier",
    item: "curved",
    from: [2, 3],
    to: [2, -3],
    handles: [
      [-1, 3],
      [2, -3],
    ],
  } as const;
  const closing = { kind: "line", item: "chord", from: curve.to, to: curve.from } as const;
  const body = engine.revolve("s_sweep", { ...ring, curves: [curve, closing] }, axis, 90);
  try {
    expect(engine.volume(body)).toBeGreaterThan(0);
  } finally {
    engine.release(body);
  }
});
