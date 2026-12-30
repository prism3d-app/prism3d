import { expect, test } from "bun:test";
import { EMPTY_DESIGN, type Step } from "../../design/design";
import { readDesign, writeDesign } from "../../design/document";
import { STEP_TYPES } from "../../step-types";
import { type LineAt, readLine } from "../line";
import { readPath } from "../path";
import { readSketch, sketchInputOf, writeSketchInput } from "../sketch";
import { lineDimensionsFixed } from "../solve-lines";

const origin = { plane: "xy", x: "0 mm", y: "0 mm" } as const;
const a = { id: "a", length: "6 mm", angle: "0 deg" };
const b = { id: "b", length: "3 mm", angle: "90 deg" };
const c = { id: "c", length: "4 mm", angle: "180 deg" };
const chain = { ...origin, shape: "line", segments: [a, b, c] } as const;
const arc = { kind: "arc", id: "rim", radius: "2 mm", start: "0 deg", sweep: "90 deg" } as const;
const path = { ...origin, shape: "path", segments: [{ ...a, kind: "line" }, arc, { ...b, kind: "line" }] } as const;
const equal = { first: "a", second: "b", kind: "equal" } as const;
const parallel = { first: "a", second: "c", kind: "parallel" } as const;
const right = { ...equal, kind: "perpendicular" } as const;
const included = { ...equal, kind: "angle", angle: "60 deg" } as const;
const distance = { ...parallel, kind: "distance", distance: "5 mm" } as const;
const square = { ...origin, shape: "rectangle", width: "4 mm", height: "8 mm", equalSides: "height" } as const;
const step = (input: Step["input"], version = 15): Step => ({
  type: "sketch",
  id: "s_base",
  version,
  enabled: true,
  name: "Outline",
  madeBy: "person",
  input,
});

test.each([
  { ...chain, relations: [equal, included, parallel, distance] },
  { ...path, relations: [equal, right] },
  square,
] as const)("v15 saves the original relation inputs for $shape while v14 refuses them", (input) => {
  const saved = step(writeSketchInput(input));
  const design = { ...EMPTY_DESIGN, steps: [saved] };
  expect(readDesign(writeDesign(design), STEP_TYPES)).toEqual({ status: "ready", design, unavailable: [] });
  expect(sketchInputOf(saved)).toStrictEqual(input);
  expect(sketchInputOf({ ...saved, version: 14 })).toBeUndefined();
});

test.each([
  [{ ...chain, relations: [{ ...equal, first: "bad/id" }] }, "relations.0.first"],
  [{ ...chain, relations: [{ ...equal, second: "a" }] }, "relations.0.second"],
  [{ ...chain, relations: [{ ...equal, first: "absent" }] }, "relations.0.first"],
  [{ ...chain, close: "join", relations: [{ ...equal, second: "join" }] }, "relations.0.second"],
  [{ ...path, relations: [{ ...equal, second: "rim" }] }, "relations.0.second"],
  [{ ...chain, relations: [equal, { ...equal, first: "b", second: "a" }] }, "relations.1.second"],
  [{ ...chain, relations: [{ ...equal, kind: "angle" }] }, "relations.0.angle"],
  [{ ...chain, relations: [{ ...parallel, kind: "distance" }] }, "relations.0.distance"],
  [{ ...chain, relations: [{ ...included, distance: "1 mm" }] }, "relations.0.distance"],
  [{ ...chain, relations: [{ ...equal, angle: "1 deg" }] }, "relations.0.angle"],
  [{ ...chain, relations: [{ ...right, unexpected: true }] }, "relations.0.unexpected"],
  [{ ...chain, relations: [{ ...equal, kind: "meet" }] }, "relations.0.kind"],
  [{ ...chain, equalSides: "height" }, "equalSides"],
  [{ ...square, relations: [] }, "relations"],
  [{ ...square, equalSides: "side" }, "equalSides"],
  [{ ...square, driving: "width" }, "equalSides"],
  [{ ...square, driving: "both" }, "equalSides"],
] as const)("v15 refuses an invalid relation in %j at %s", (input, field) => {
  const saved = step(input);
  expect(sketchInputOf(saved)).toBeUndefined();
  expect(readDesign(writeDesign({ ...EMPTY_DESIGN, steps: [saved] }), STEP_TYPES)).toEqual({
    status: "damaged",
    field: `steps.0.input.${field}`,
  });
});

test("the equal rectangle extent follows its master but cannot itself drive", () => {
  expect(readSketch(square, EMPTY_DESIGN)).toMatchObject({ width: 8, height: 8 });
  expect(readSketch({ ...square, equalSides: "width", driving: "width" }, EMPTY_DESIGN)).toMatchObject({
    width: 4,
    height: 4,
  });
  expect(readSketch({ ...square, driving: "both" }, EMPTY_DESIGN)).toBeUndefined();
  expect(readSketch({ ...square, driving: "width" }, EMPTY_DESIGN)).toBeUndefined();
  const misplaced = { ...square, relations: [equal] };
  expect(readSketch(misplaced, EMPTY_DESIGN)).toBeUndefined();
});

test("transitive equal links use the first seed unless a later member drives", () => {
  const input: LineAt<string> = { ...chain, relations: [{ ...equal, first: "c" }, equal] };
  expect(readLine(input, EMPTY_DESIGN)?.curves.map(({ to }) => to)).toEqual([
    [6, 0],
    [6, 6],
    [0, 6],
  ]);
  const fixed = { ...c, driving: "length" } as const;
  expect(readLine({ ...input, segments: [a, b, fixed] }, EMPTY_DESIGN)?.curves.map(({ to }) => to)).toEqual([
    [4, 0],
    [4, 4],
    [0, 4],
  ]);
  expect(readLine({ ...input, segments: [{ ...a, driving: "both" }, b, fixed] }, EMPTY_DESIGN)).toBeUndefined();
});

test("a path solves across an arc, then constructs the arc at the new endpoint", () => {
  const input = {
    ...path,
    relations: [equal, right],
    segments: [{ ...a, kind: "line", angle: "30 deg" }, arc, { ...b, kind: "line", driving: "both" }],
  } as const;
  expect(readPath(input, EMPTY_DESIGN)?.curves.map(({ to }) => to)).toEqual([
    [3, 0],
    [1, 2],
    [1, 5],
  ]);
});

test.each([included, { ...included, first: "b", second: "a" }])(
  "the same interior angle turns the outgoing line toward its picked side for %j",
  (relation) => {
    for (const sign of [1, -1]) {
      const segments = [a, { ...b, angle: `${sign * 90} deg`, length: "2 mm" }];
      const tip = readLine({ ...chain, segments, relations: [relation] }, EMPTY_DESIGN)?.curves[1]?.to;
      expect(tip?.[0]).toBeCloseTo(5, 9);
      expect(tip?.[1]).toBeCloseTo(sign * Math.sqrt(3), 9);
    }
  },
);

test("a linked direction group follows a later fixed axis and retains opposite traversal", () => {
  const segments = [
    { ...a, angle: "15 deg" },
    { ...b, angle: "70 deg" },
    { ...c, axis: "horizontal" },
  ] as const;
  const input = { ...chain, segments, relations: [right, parallel] };
  expect(readLine(input, EMPTY_DESIGN)?.curves.map(({ to }) => to)).toEqual([
    [6, 0],
    [6, 3],
    [2, 3],
  ]);
});

test("a second driving direction can force the less near turn", () => {
  const segments = [
    { ...a, driving: "angle" },
    { ...b, angle: "110 deg" },
    { ...c, angle: "120 deg", driving: "angle" },
  ] as const;
  const relations = [included, { ...included, first: "b", second: "c" }];
  const input = { ...chain, segments, relations };
  expect(readLine(input, EMPTY_DESIGN)?.curves[1]?.to[1]).toBeCloseTo((-3 * Math.sqrt(3)) / 2, 9);
});

test("separated segments use the angle between their directions, not its supplement", () => {
  const angled = { ...included, second: "c" };
  const result = readLine(
    { ...chain, segments: [a, b, { ...c, angle: "-10 deg" }], relations: [angled] },
    EMPTY_DESIGN,
  );
  expect(result?.curves[2]?.to[0]).toBeCloseTo(8, 9);
  expect(result?.curves[2]?.to[1]).toBeCloseTo(3 - 2 * Math.sqrt(3), 9);
});

test("a free equal group changes as a unit to reach a projected distance", () => {
  const input = { ...chain, relations: [equal, distance] };
  expect(readLine(input, EMPTY_DESIGN)?.curves.map(({ to }) => to)).toEqual([
    [5, 0],
    [5, 5],
    [1, 5],
  ]);
  const fixed = { ...a, driving: "length" } as const;
  expect(readLine({ ...input, segments: [fixed, b, c] }, EMPTY_DESIGN)).toBeUndefined();
});

test("overlapping distances adjust independent connectors, or fail if no two gaps fit", () => {
  const segments = [a, b, c, { ...b, id: "d" }, { ...a, id: "e" }];
  const span = { ...distance, second: "e", distance: "12 mm" };
  for (const relations of [
    [distance, span],
    [span, distance],
  ]) {
    const result = readLine({ ...chain, segments, relations }, EMPTY_DESIGN);
    expect(result?.curves.map(({ to }) => to[1])).toEqual([0, 5, 5, 12, 12]);
  }
  const relations = [distance, span, { ...span, first: "c", distance: "6 mm" }];
  expect(readLine({ ...chain, segments, relations }, EMPTY_DESIGN)).toBeUndefined();
});

test("a redundant overall gap cannot fix a third free length", () => {
  const arm = { id: "a", length: 8, angle: 0, driving: "both" };
  const connector = { id: "b", length: 4, angle: 90, axis: "vertical" };
  const segments = [
    arm,
    connector,
    { ...arm, id: "c", angle: 180 },
    { ...connector, id: "d" },
    { ...arm, id: "e" },
    { ...connector, id: "f" },
  ];
  const gaps = [
    { ...distance, distance: 4 },
    { ...distance, first: "c", second: "e", distance: 4 },
    { ...distance, second: "e", distance: 8 },
  ];
  expect(lineDimensionsFixed(segments, gaps)).toBe(false);
  expect(lineDimensionsFixed(segments, [...gaps, { ...equal, first: "f" }])).toBe(true);
  expect(lineDimensionsFixed(segments, [...gaps, { ...distance, distance: 6 }])).toBe(false);
});

test("a large coordinate cannot silently change a constrained length or a square side", () => {
  const x = "10000000000000000 mm";
  expect(
    readLine({ ...chain, x, relations: [equal], segments: [{ ...a, length: "3 mm" }, b] }, EMPTY_DESIGN),
  ).toBeUndefined();
  expect(readSketch({ ...square, x, height: "3 mm" }, EMPTY_DESIGN)).toBeUndefined();
});

test("a reversed distance pair moves an oblique free connector, preserving side, after parallelism", () => {
  const segments = [a, { ...b, angle: "-30 deg" }, { ...c, angle: "170 deg" }];
  const relations = [{ ...distance, first: "c", second: "a" }, parallel];
  const tip = readLine({ ...chain, segments, relations }, EMPTY_DESIGN)?.curves[2]?.to;
  expect(tip?.[0]).toBeCloseTo(2 + 5 * Math.sqrt(3), 9);
  expect(tip?.[1]).toBeCloseTo(-5, 9);
});

test("relations resolve before a round trims both lines", () => {
  const input = {
    ...chain,
    segments: [a, { ...b, angle: "75 deg" }],
    relations: [equal, right],
    rounds: [{ after: "a", id: "round", radius: "1 mm" }],
  };
  expect(readLine(input, EMPTY_DESIGN)?.curves.map(({ to }) => to)).toEqual([
    [5, 0],
    [6, 1],
    [6, 6],
  ]);
});

test.each([
  { relations: [parallel, { ...right, second: "c" }] },
  { relations: [right, included] },
  {
    relations: [included],
    segments: [
      { ...a, axis: "horizontal" },
      { ...b, driving: "angle" },
    ],
  },
  { relations: [{ ...included, angle: "180 deg" }] },
  { relations: [{ ...included, angle: "0 deg" }] },
  { relations: [{ ...included, angle: "4 mm" }] },
  { relations: [{ ...distance, distance: "0 mm" }] },
  { relations: [{ ...distance, distance: "1 deg" }] },
  { relations: [{ ...distance, second: "b" }], segments: [a, { ...b, angle: "0 deg" }] },
  { relations: [distance], segments: [a, b, { ...c, angle: "170 deg" }] },
  { relations: [distance], segments: [a, { ...b, driving: "length" }, c] },
  { relations: [distance], segments: [a, { ...b, angle: "0 deg" }, c] },
  { relations: [equal], segments: [a, { ...b, length: "-1 mm" }] },
  { relations: [equal], segments: [a, b, a] },
  { relations: [equal, equal] },
  { relations: [{ ...equal, second: "missing" }] },
] as const)("preview refuses inconsistent or unsafe relations %j", (change) => {
  expect(readSketch({ ...chain, ...change }, EMPTY_DESIGN)).toBeUndefined();
});
