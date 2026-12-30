import { expect, test } from "bun:test";
import { type Design, EMPTY_DESIGN, type Step } from "../../design/design";
import { STEP_TYPES } from "../../step-types";
import { Builder } from "../builder";
import { OtherEngine } from "./steps";

const step = (id: string, type: string, version: number, input: Step["input"]): Step => ({
  id,
  type,
  version,
  name: id,
  enabled: true,
  madeBy: "person",
  input,
});
const solid = (id: string, profile: string, distance: string) =>
  step(id, "extrude", 1, { profile: { kind: "step", step: profile }, distance });
const rectangle = (id: string, width: string, x = "0 mm") =>
  step(id, "sketch", 2, { shape: "rectangle", plane: "xy", x, y: "0 mm", width, height: "20 mm" });
const ring = (diameter: string) =>
  step("s_ring", "sketch", 12, { shape: "circle", plane: "xy", x: "50 mm", y: "10 mm", diameter });
const oval = step("s_oval", "sketch", 12, {
  shape: "slot",
  plane: "xy",
  x: "0 mm",
  y: "40 mm",
  spacing: "20 mm",
  width: "10 mm",
  angle: "0 deg",
});
const model = (width = "30 mm", diameter = "8 mm") => [
  rectangle("s_base", width),
  solid("s_plate", "s_base", "10 mm"),
  ring(diameter),
  solid("s_post", "s_ring", "15 mm"),
  oval,
  solid("s_bar", "s_oval", "5 mm"),
];

const edge = (...faces: string[]) => ({ kind: "edge", faces });
const frontTop = edge("s_plate/end", "s_plate/side/front");
const upright = edge("s_plate/side/front", "s_plate/side/left");
const rim = edge("s_post/end", "s_post/side/rim");
const cap = edge("s_bar/end", "s_bar/side/cap_end");
const links = (...edges: ReturnType<typeof edge>[]) => edges.map((edge, at) => ({ id: `projection_${at + 1}`, edge }));

const guide = (projections: Step["input"][string], more: Step["input"] = {}) =>
  step("s_guide", "sketch", 12, {
    shape: "circle",
    plane: "xy",
    x: "0 mm",
    y: "0 mm",
    diameter: "2 mm",
    ...more,
    projections,
  });
const withGuide = (guide: Step, steps = model()): Design => ({ ...EMPTY_DESIGN, steps: [...steps, guide] });

async function build(builder: Builder, design: Design) {
  const built = await builder.build(design);
  if (!built) throw new Error("It was replaced by another run");
  return built.ok ? builder.show(built.bodies).sketches.get("s_guide") : Object.fromEntries(built.failures);
}
const setUp = () => new Builder(new OtherEngine(), STEP_TYPES);

test("straight and circular edges are drawn exactly on the sketch plane, apart from the outline", async () => {
  const built = await build(setUp(), withGuide(guide(links(frontTop, rim, cap))));
  expect(built).toMatchObject({
    curves: [{ kind: "circle", centre: [0, 0], radius: 1 }],
    projected: [
      { kind: "line", item: "projection_1", from: [0, 0], to: [30, 0] },
      { kind: "circle", item: "projection_2", centre: [50, 10], radius: 4 },
      {
        kind: "arc",
        item: "projection_3",
        from: [20, 35],
        to: [20, 45],
        centre: [20, 40],
        radius: 5,
        start: -Math.PI / 2,
        sweep: Math.PI,
      },
    ],
  });
});

test("a sketch without projections has none, and a projection follows its edge when the model changes", async () => {
  const builder = setUp();
  const { projections: _, ...plain } = guide([]).input;
  expect(await build(builder, withGuide(step("s_guide", "sketch", 12, plain)))).not.toHaveProperty("projected");

  const linked = guide(links(frontTop, rim));
  expect(await build(builder, withGuide(linked))).toMatchObject({
    projected: [
      { kind: "line", from: [0, 0], to: [30, 0] },
      { kind: "circle", centre: [50, 10], radius: 4 },
    ],
  });
  expect(await build(builder, withGuide(linked, model("45 mm", "12 mm")))).toMatchObject({
    projected: [
      { kind: "line", from: [0, 0], to: [45, 0] },
      { kind: "circle", centre: [50, 10], radius: 6 },
    ],
  });
});

const standing = { placement: { distance: "5 mm", angle: "90 deg", axis: "across" } };

test("edges drop straight onto a moved and tilted plane, where an edge along the old direction has a length", async () => {
  expect(await build(setUp(), withGuide(guide(links(frontTop, upright), standing)))).toMatchObject({
    frame: { origin: [0, -5, 0], right: [1, 0, 0], up: [0, 0, 1], normal: [0, -1, 0] },
    projected: [
      { kind: "line", from: [0, 10], to: [30, 10] },
      { kind: "line", from: [0, 0], to: [0, 10] },
    ],
  });
});

test("an edge with no exact curve on the plane fails the sketch at that edge instead of approximating it", async () => {
  const refused = (at: number) => ({
    s_guide: { reason: "projection", field: `input.projections.${at}.edge` } as const,
  });
  // Seen end on, a straight edge is a point.
  expect(await build(setUp(), withGuide(guide(links(frontTop, upright))))).toEqual(refused(1));
  // Seen from the side, a circle is not a circle.
  expect(await build(setUp(), withGuide(guide(links(rim, frontTop), standing)))).toEqual(refused(0));
  expect(await build(setUp(), withGuide(guide(links(frontTop, cap), standing)))).toEqual(refused(1));
});

test("a lost or split source edge fails the sketch at its own field and never binds to a nearby edge", async () => {
  const gone = edge("s_plate/end", "s_plate/side/gone");
  expect(await build(setUp(), withGuide(guide(links(frontTop, gone))))).toEqual({
    s_guide: { reason: "missing", field: "input.projections.1.edge" } as const,
  });

  const notch = step("s_notch", "sketch", 2, {
    shape: "rectangle",
    plane: "xy",
    x: "10 mm",
    y: "-5 mm",
    width: "10 mm",
    height: "10 mm",
  });
  const cut = step("s_cut", "extrude", STEP_TYPES.latest("extrude")?.version ?? 0, {
    profile: { kind: "step", step: "s_notch" },
    distance: "12 mm",
    target: { kind: "body", body: "s_plate/1" },
  });
  const builder = setUp();
  const split = withGuide(guide(links(rim, frontTop)), [...model(), notch, cut]);
  expect(await build(builder, split)).toEqual({
    s_guide: { reason: "ambiguous", field: "input.projections.1.edge" } as const,
  });
  // Without the cut the same sketch builds again: the link was kept, not rebound.
  expect(await build(builder, withGuide(guide(links(rim, frontTop))))).toMatchObject({
    projected: [{ kind: "circle" }, { kind: "line", from: [0, 0], to: [30, 0] }],
  });
});
