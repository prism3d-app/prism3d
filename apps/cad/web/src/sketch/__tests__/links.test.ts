import { expect, test } from "bun:test";
import { EMPTY_DESIGN, type Step } from "../../design/design";
import { readStepInput } from "../../design/step-types";
import { STEP_TYPES } from "../../step-types";
import { readSketch, sketchInputOf, writeSketchInput } from "../sketch";

const origin = { plane: "xy", x: "0 mm", y: "0 mm" } as const;
const circle = { ...origin, shape: "circle", diameter: "6 mm" } as const;
const leg = { id: "base", length: "10 mm", angle: "0 deg" };
const line = { ...origin, shape: "line", segments: [leg] } as const;
const arc = { kind: "arc", id: "bend", start: "0 deg", sweep: "90 deg", radius: "2 mm" } as const;
const path = { ...origin, shape: "path", segments: [arc] } as const;
const guide = { id: "axis", startX: "1 mm", startY: "-4 mm", endX: "1 mm", endY: "4 mm" };
const step = (input: Step["input"], id = "s_base"): Step => ({
  id,
  input,
  type: "sketch",
  version: 16,
  name: "Source",
  enabled: true,
  madeBy: "person",
});
const design = (...steps: Step[]) => ({ ...EMPTY_DESIGN, steps });
const target = { kind: "item", item: "rim", step: "s_base" } as const;
const fixed = { ...target, item: "base" };
const concentric = { kind: "concentric", item: "rim", target } as const;
const equal = { ...concentric, kind: "equalRadius" } as const;
const tangent = { kind: "tangent", item: "base", target, side: "left" } as const;
const midpoint = { kind: "midpoint", item: "rim", point: "center", target: fixed } as const;
const touching = { ...midpoint, kind: "touching", targetPoint: "end" } as const;
const symmetric = { ...touching, kind: "symmetric", axis: "axis" } as const;
const linked = { ...circle, links: [concentric] };
const source = design(step({ ...circle, x: "4 mm", y: "5 mm", diameter: "8 mm" }));

test("v16 persists item references, not the calculated positions", () => {
  const saved = step(writeSketchInput(linked), "s_next");
  expect(sketchInputOf(saved)).toStrictEqual(linked);
  expect(sketchInputOf({ ...saved, version: 15 })).toBeUndefined();
  expect(STEP_TYPES.leaves(saved).filter((leaf) => leaf.kind === "reference")).toMatchObject([
    { field: "input.links.0.target", reference: target },
  ]);
  expect(readSketch(linked, source)).toMatchObject({ x: 4, y: 5, diameter: 6 });
  expect(readSketch({ ...circle, links: [equal, concentric] }, source)).toMatchObject({ x: 4, y: 5, diameter: 8 });
});

test.each([
  [{ ...linked, links: [null] }, "links.0"],
  [{ ...linked, links: Array(513).fill(concentric) }, "links"],
  [{ ...linked, links: [concentric, concentric] }, "links.1.target"],
  [{ ...linked, links: [{ ...concentric, kind: "equal" }] }, "links.0.kind"],
  [{ ...linked, links: [{ ...concentric, target: { kind: "step", step: "s_base" } }] }, "links.0.target"],
  [{ ...linked, links: [{ ...concentric, item: "unknown" }] }, "links.0.item"],
  [{ ...linked, links: [{ ...concentric, side: "left" }] }, "links.0.side"],
  [{ ...linked, links: [{ ...concentric, point: "center" }] }, "links.0.point"],
  [{ ...linked, links: [{ ...midpoint, targetPoint: "start" }] }, "links.0.targetPoint"],
  [{ ...linked, links: [{ ...midpoint, point: "start" }] }, "links.0.point"],
  [{ ...linked, links: [{ ...touching, axis: "axis" }] }, "links.0.axis"],
  [{ ...linked, links: [symmetric] }, "links.0.axis"],
  [{ ...linked, links: [{ kind: "touching", target, item: "rim", point: "center" }] }, "links.0.targetPoint"],
  [{ ...linked, links: [{ kind: "midpoint", target, item: "rim" }] }, "links.0.point"],
  [{ ...line, links: [{ ...equal, item: "base" }] }, "links.0.item"],
  [{ ...line, links: [{ ...midpoint, item: "base" }] }, "links.0.point"],
  [{ ...line, links: [{ kind: "tangent", item: "base", target }] }, "links.0.side"],
  [{ ...line, close: "join", links: [{ ...tangent, item: "join" }] }, "links.0.item"],
  [{ ...linked, placement: { axis: "up", distance: "0 mm", angle: "0 deg" } }, "links"],
  [{ ...linked, face: { kind: "face", face: "s_base/end" } }, "links"],
  [{ ...origin, shape: "rectangle", width: "2 mm", height: "3 mm", links: [midpoint] }, "links"],
  [
    {
      ...path,
      segments: [
        arc,
        {
          kind: "bezier",
          id: "tip",
          startHandleX: "0 mm",
          startHandleY: "1 mm",
          endHandleX: "1 mm",
          endHandleY: "2 mm",
          endX: "2 mm",
          endY: "2 mm",
        },
      ],
      links: [{ ...equal, item: "bend" }],
    },
    "links",
  ],
] as const)("refuse malformed or misplaced link in %j at %s", (input, field) => {
  const type = STEP_TYPES.latest("sketch");
  if (!type) throw new Error("Missing sketch");
  expect(readStepInput(type, input)).toEqual({ ok: false, field: `input.${field}` });
});

test("touching moves the entire internally constrained chain by its trimmed endpoint", () => {
  const input = {
    ...line,
    segments: [leg, { id: "rise", length: "3 mm", angle: "80 deg" }],
    relations: [{ kind: "perpendicular", first: "base", second: "rise" }],
    rounds: [{ id: "join", after: "base", radius: "1 mm" }],
    links: [{ ...touching, item: "base", point: "end", target, targetPoint: "center" }],
  } as const;
  expect(readSketch(input, source)).toMatchObject({
    x: -5,
    y: 5,
    curves: [
      { item: "base", from: [-5, 5], to: [4, 5] },
      { item: "join", centre: [4, 6], to: [5, 6] },
      { item: "rise", to: [5, 8] },
    ],
  });
});

test("midpoint uses a shortened rectangle side after equal extents and rounding", () => {
  const rectangle = {
    ...origin,
    shape: "rectangle",
    width: "8 mm",
    height: "4 mm",
    equalSides: "width",
    rounds: [{ after: "right", id: "join", radius: "2 mm" }],
  };
  const links = [{ ...midpoint, target: { ...fixed, item: "right" } }];
  expect(readSketch({ ...circle, links }, design(step(rectangle)))).toMatchObject({ x: 8, y: 3 });
  const legacy = { ...origin, width: "8 mm", height: "4 mm" };
  expect(readSketch({ ...circle, links }, design({ ...step(legacy), version: 1 }))).toMatchObject({ x: 8, y: 2 });
});

test("reflection uses the infinite guide and leaves the guide in its original position", () => {
  const input = { ...circle, links: [symmetric], construction: [guide] };
  expect(readSketch(input, design(step({ ...line, y: "5 mm" })))).toMatchObject({
    x: -8,
    y: 5,
    construction: [{ item: "axis", from: [1, -4], to: [1, 4] }],
  });
  expect(readSketch({ ...input, construction: [{ ...guide, endY: "-4 mm" }] }, source)).toBeUndefined();
});

test("an endpoint stays with its item when another line is inserted ahead of it", () => {
  const leading = { id: "lead", length: "4 mm", angle: "90 deg" };
  const links = [{ ...touching, item: "base", point: "start" }] as const;
  const input = { ...line, links };
  expect(readSketch(input, design(step(line)))).toMatchObject({ curves: [{ from: [10, 0], to: [20, 0] }] });
  expect(readSketch(input, design(step({ ...line, segments: [leading, leg] })))).toMatchObject({
    curves: [{ from: [10, 4], to: [20, 4] }],
  });
  expect(readSketch(input, design(step({ ...line, segments: [leading] })))).toBeUndefined();
});

test("a translation must not collapse an independent line or change its driven length", () => {
  const far = design(step({ ...circle, x: "10000000000000000 mm" }));
  const links = [{ ...touching, item: "base", point: "start", target, targetPoint: "center" }] as const;
  const segments = [{ ...leg, length: "3 mm", driving: "both" }] as const;
  expect(readSketch({ ...line, segments, links }, far)).toBeUndefined();
});

test("an equal radius changes a connected arc before positioning, regardless of link order", () => {
  const move = { ...touching, item: "bend", point: "end" } as const;
  const resize = { ...equal, item: "bend", target: { ...target, step: "s_disc" } };
  const prior = design(step(line), step(circle, "s_disc"));
  for (const links of [
    [move, resize],
    [resize, move],
  ]) {
    expect(readSketch({ ...path, segments: [{ ...leg, kind: "line" }, arc], links }, prior)).toMatchObject({
      x: 3,
      y: -3,
      curves: [
        { item: "base", to: [13, -3] },
        { item: "bend", radius: 3, centre: [10, -3], to: [10, 0] },
      ],
    });
  }
  expect(
    readSketch({ ...circle, links: [{ ...equal, target: { ...target, item: "bend" } }] }, design(step(path))),
  ).toMatchObject({ diameter: 4 });
});

test("a directed line follows the circle on either chosen side without sliding along it", () => {
  expect(readSketch({ ...line, links: [tangent] }, source)).toMatchObject({ x: 0, y: 1 });
  expect(readSketch({ ...line, links: [{ ...tangent, side: "right" }] }, source)).toMatchObject({ x: 0, y: 9 });
  const moving = { ...circle, links: [{ ...tangent, item: "rim", target: fixed }] };
  expect(readSketch(moving, design(step(line)))).toMatchObject({ x: 0, y: 3 });
  expect(readSketch({ ...moving, x: "11 mm" }, design(step(line)))).toBeUndefined();
  expect(readSketch({ ...line, x: "5 mm", links: [tangent] }, source)).toBeUndefined();
});

test("line tangency requires the radial contact to lie on the actual arc", () => {
  const input = { ...path, links: [{ ...tangent, item: "bend", target: fixed, side: "right" }] } as const;
  expect(readSketch(input, design(step(line)))).toMatchObject({ x: 0, y: -2 });
  expect(readSketch({ ...input, links: [{ ...input.links[0], side: "left" }] }, design(step(line)))).toBeUndefined();
  const moving = { ...line, links: [{ ...tangent, side: "right", target: { ...target, item: "bend" } }] } as const;
  expect(readSketch(moving, design(step(path)))).toMatchObject({ x: 0, y: 2 });
});

test("external tangency preserves the seed direction and checks both arc sweeps", () => {
  const link = { kind: "tangent", item: "bend", target: { ...target, item: "bend" } } as const;
  const moving = { ...path, x: "10 mm", segments: [{ ...arc, start: "180 deg" }], links: [link] };
  const earlier = design(step(path));
  expect(readSketch(moving, earlier)).toMatchObject({ x: 4, y: 0 });
  expect(readSketch({ ...moving, segments: [arc] }, earlier)).toBeUndefined();
  expect(readSketch(moving, design(step({ ...path, segments: moving.segments })))).toBeUndefined();
  expect(readSketch({ ...moving, x: "0 mm" }, earlier)).toBeUndefined();
  expect(readSketch({ ...circle, x: "4 mm", links: [{ ...concentric, kind: "tangent" }] }, source)).toMatchObject({
    x: 4,
    y: -2,
  });
});

test("all position and radius constraints must still hold after the last change", () => {
  const other = { ...target, step: "s_next" };
  const prior = design(...source.steps, step(circle, other.step));
  const match = { ...touching, target, targetPoint: "center" } as const;
  expect(readSketch({ ...circle, links: [concentric, match] }, prior)).toMatchObject({ x: 4, y: 5 });
  expect(readSketch({ ...circle, links: [concentric, { ...match, target: other }] }, prior)).toBeUndefined();
  expect(readSketch({ ...circle, links: [equal, { ...equal, target: other }] }, prior)).toBeUndefined();
  const anchor = { ...touching, item: "base", point: "start", target, targetPoint: "center" } as const;
  expect(readSketch({ ...line, links: [tangent, anchor] }, prior)).toBeUndefined();
});

test("two independent line tangents position a circle; another parallel tangent must agree", () => {
  const vertical = { ...line, x: "10 mm", segments: [{ ...leg, angle: "90 deg" }] };
  const prior = design(step(line), step(vertical, "s_next"));
  const first = { ...tangent, item: "rim", target: fixed };
  const second = { ...first, target: { ...fixed, step: "s_next" } };
  for (const links of [
    [first, second],
    [second, first],
  ]) {
    expect(readSketch({ ...circle, links }, prior)).toMatchObject({ x: 7, y: 3 });
    expect(readSketch({ ...circle, links: [...links, { ...first, side: "right" }] }, prior)).toBeUndefined();
  }
});

test("a point requirement that slides a circle along a tangent must still meet the finite line", () => {
  const above = { ...circle, x: "7 mm", y: "3 mm" };
  const touch = { ...touching, target: { ...target, step: "s_next" }, targetPoint: "center" } as const;
  const input = { ...circle, links: [{ ...tangent, item: "rim", target: fixed }, touch] };
  expect(readSketch(input, design(step(line), step(above, "s_next")))).toMatchObject({ x: 7, y: 3 });
  expect(readSketch(input, design(step(line), step({ ...above, x: "11 mm" }, "s_next")))).toBeUndefined();
});

test.each([
  { ...circle, links: [{ ...equal, target: fixed }] },
  { ...circle, links: [{ ...concentric, target: fixed }] },
  { ...circle, links: [{ ...touching, targetPoint: "center" }] },
  { ...circle, links: [{ ...concentric, kind: "tangent", target: fixed }] },
  { ...line, links: [{ ...tangent, target: fixed }] },
] as const)("a valid line ID cannot hide an incompatible pick %j", (input) => {
  expect(readSketch(input, design(step(line)))).toBeUndefined();
});

test("an invalid link can be removed without changing the seed", () => {
  expect(readSketch({ ...linked, links: [{ ...concentric, axis: "missing" }] }, source)).toBeUndefined();
  expect(readSketch({ ...linked, links: [] }, source)).toMatchObject({ x: 0, y: 0, diameter: 6 });
});

test.each([
  { ...linked, links: [{ ...concentric, target: fixed }] },
  { ...linked, links: [{ ...midpoint, target }] },
  { ...linked, links: [{ ...touching, target }] },
  { ...linked, links: [{ ...tangent, item: "rim" }] },
  { ...linked, links: [{ ...concentric, target: { ...target, item: "gone" } }] },
  { ...linked, links: [{ ...concentric, target: { ...target, step: "s_gone" } }] },
  { ...linked, links: [equal], diameter: "0 mm" },
  { ...linked, links: [equal], diameter: "not_a_size" },
  { ...linked, plane: "xz" },
  { ...path, segments: [{ ...arc, radius: "0 mm" }], links: [{ ...equal, item: "bend" }] },
] as const)("preview refuses incompatible, unresolved or collapsed links %j", (input) => {
  expect(readSketch(input, source)).toBeUndefined();
});

test("preview rejects unavailable references rather than falling back to a nearby item", () => {
  const placed = { ...circle, placement: { axis: "up", distance: "0 mm", angle: "0 deg" } };
  for (const steps of [
    [step(placed)],
    [step(circle), step(circle)],
    [step({ ...circle, diameter: "-1 mm" })],
    [step({ ...circle, face: { kind: "face", face: "s_other/end" } })],
    [{ ...step(circle), enabled: false }],
    [step(linked)],
    [step({ ...circle, links: [{ ...concentric, target: { ...target, step: "s_next" } }] }), step(linked, "s_next")],
  ]) {
    expect(readSketch(linked, design(...steps))).toBeUndefined();
    expect(readSketch(circle, design(...steps))).toMatchObject({ diameter: 6 });
  }
});

test("a deep chain sharing position and radius resolves each predecessor in history order", () => {
  const steps = [...source.steps];
  for (let i = 1000; i < 1100; i++) {
    const previous = { ...target, step: i === 1000 ? target.step : `s_${i - 1}` };
    steps.push(
      step(
        {
          ...circle,
          links: [
            { ...concentric, target: previous },
            { ...equal, target: previous },
          ],
        },
        `s_${i}`,
      ),
    );
  }
  const link = { ...concentric, target: { ...target, step: "s_1099" } };
  expect(readSketch({ ...circle, links: [link, { ...link, kind: "equalRadius" }] }, design(...steps))).toMatchObject({
    x: 4,
    y: 5,
    diameter: 8,
  });
});
