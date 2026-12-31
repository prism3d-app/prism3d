import { describe, expect, test } from "bun:test";
import type { Design, Step } from "../../design/design";
import type { PartReference } from "../../design/references";
import { StepTypes } from "../../design/step-types";
import { buildStep } from "../build-step";
import { Builder, type Built } from "../builder";
import { cutting, kinds, leftEdge, OtherEngine, raised, rounded, sketched, slotted, types } from "./steps";

function setUp() {
  const engine = new OtherEngine();
  const builder = new Builder(engine, types);
  /** What the engine was asked to make this time. */
  const build = async (design: Design) => {
    engine.made.length = 0;
    const built = await builder.build(design);
    if (!built) throw new Error("It was replaced by another run");
    return { built, made: [...engine.made] };
  };
  return { engine, builder, build };
}

const withSteps = (...steps: readonly Step[]): Design => ({ ...slotted, steps: [...slotted.steps, ...steps] });
const sized = (design: Design, name: string, value: string): Design => ({
  ...design,
  parameters: design.parameters.map((parameter) => (parameter.name === name ? { ...parameter, value } : parameter)),
});
const without = (design: Design, id: string): Design => ({
  ...design,
  steps: design.steps.filter((step) => step.id !== id),
});
const idsOf = (built: Built) => (built.ok ? built.bodies.map(({ id }) => id) : built.failures);
/** How far the bodies reach along x. */
function widthOf(built: Built) {
  if (!built.ok) throw new Error("It failed");
  const xs = built.bodies.flatMap(({ drawing }) => [...drawing.mesh.points].filter((_, at) => at % 3 === 0));
  return Math.max(...xs) - Math.min(...xs);
}

describe("building again", () => {
  const design = withSteps(rounded("s_round", [leftEdge]));

  test("runs every step the first time and none when nothing changed", async () => {
    const { build } = setUp();
    const first = await build(design);
    expect(idsOf(first.built)).toEqual(["s_plate/1"]);
    expect(first.made).toEqual(["s_plate", "s_slot", "s_round"]);
    const again = await build(design);
    expect(again.made).toEqual([]);
    expect(again.built).toEqual(first.built);
  });

  test("starts from the first step whose sizes changed", async () => {
    const { build } = setUp();
    await build(design);
    expect((await build(sized(design, "slot", "20 mm"))).made).toEqual(["s_slot", "s_round"]);
    const wider = await build(sized(design, "width", "60 mm"));
    expect(wider.made).toEqual(["s_plate", "s_slot", "s_round"]);
    expect(widthOf(wider.built)).toBeCloseTo(60, 3);
  });

  test("runs nothing for a name, a maker, or a formula that comes to the same size", async () => {
    const { build } = setUp();
    await build(design);
    const steps = design.steps.map((step) => ({ ...step, name: "Other", madeBy: "agent" as const }));
    expect((await build(sized({ ...design, steps }, "width", "20 mm * 2"))).made).toEqual([]);
  });

  test("leaves out a step that is turned off", async () => {
    const { build } = setUp();
    const off = slotted.steps.map((step) => (step.id === "s_slot" ? { ...step, enabled: false } : step));
    expect((await build({ ...slotted, steps: off })).made).toEqual(["s_plate"]);
  });

  test("gives the same as building from nothing, whatever came before", async () => {
    const { build } = setUp();
    const designs = [
      design,
      sized(design, "slot", "5 mm"),
      slotted,
      without(design, "s_slot"),
      sized(design, "width", "70 mm"),
    ];
    for (const next of designs) expect((await build(next)).built).toEqual((await setUp().build(next)).built);
  });
});

describe("a step that fails", () => {
  const failures = async (design: Design) => {
    const { built } = await setUp().build(design);
    return built.ok ? {} : Object.fromEntries(built.failures);
  };
  const lost: PartReference = { ...leftEdge, near: ["s_gone1/end"] };

  test("says what it could not find, and in which field", async () => {
    expect(await failures(withSteps(rounded("s_round", [leftEdge, lost])))).toEqual({
      s_round: { reason: "ambiguous", field: "input.edges.1" },
    });
    expect(await failures(sized(withSteps(rounded("s_round", [leftEdge])), "slot", "-1 mm"))).toEqual({
      s_round: { reason: "missing", field: "input.edges.0" },
    });
  });

  test("says what the engine could not make", async () => {
    expect(await failures(withSteps(rounded("s_round", [leftEdge], "80 mm")))).toEqual({
      s_round: { reason: "impossible", items: ["edge_1"] },
    });
  });

  test("fails the steps that need it, and no others", async () => {
    const flat = [sketched("s_flat", "50 mm", "5 mm"), raised("s_none", "s_flat", "0 mm")];
    const after = [cutting("s_need", "s_line", "s_none/1"), cutting("s_more", "s_line", "s_need/1")];
    expect(await failures(withSteps(...flat, ...after, rounded("s_round", [leftEdge])))).toEqual({
      s_none: { reason: "impossible", items: [] },
      s_need: { reason: "source", step: "s_none" },
      s_more: { reason: "source", step: "s_need" },
    });
  });

  test("points at the field when a step, a sketch or a body is not there", async () => {
    expect(await failures(without(slotted, "s_line"))).toEqual({ s_slot: { reason: "missing", field: "input.from" } });
    expect(await failures(withSteps(raised("s_more", "s_plate", "5 mm")))).toEqual({
      s_more: { reason: "missing", field: "input.profile" },
    });
    expect(await failures(withSteps(cutting("s_more", "s_line", "s_plate/2")))).toEqual({
      s_more: { reason: "missing", field: "input.cut" },
    });
  });

  test("works again once it is repaired", async () => {
    const { build } = setUp();
    const design = withSteps(rounded("s_round", [leftEdge], "80 mm"));
    expect((await build(design)).built.ok).toBe(false);
    const repaired = await build(withSteps(rounded("s_round", [leftEdge], "2 mm")));
    expect(repaired).toMatchObject({ built: { ok: true }, made: ["s_round"] });
  });
});

describe("what the engine holds", () => {
  test("is only what the steps still need", async () => {
    const { engine, build } = setUp();
    await build(slotted);
    // The plate before and after the slot. The shape that cut it is let go.
    expect(engine.held).toBe(2);
    await build(sized(slotted, "slot", "18 mm"));
    expect(engine.held).toBe(2);
    await build(withSteps(rounded("s_round", [leftEdge], "80 mm")));
    expect(engine.held).toBe(2);
    // The shape to cut with was made before the body turned out to be missing.
    await build(withSteps(cutting("s_more", "s_line", "s_plate/2")));
    expect(engine.held).toBe(2);
    await build({ ...slotted, steps: [] });
    expect(engine.held).toBe(0);
  });

  test("preview releases its temporary body without changing the retained solid", async () => {
    const { engine, builder, build } = setUp();
    const { built } = await build(slotted);
    if (!built.ok) throw new Error("Expected a solid to show");
    builder.show(built.bodies);
    const input = { profile: { kind: "step", step: "s_base" }, distance: "width / 2" } as const;
    const candidate = builder.previewSolid(slotted, { kind: "extrude", input });
    expect(candidate?.id).toBe("s_preview/1");
    expect(engine.held).toBe(2);
    expect(builder.measure([{ body: "s_plate/1", kind: "body", index: 0 }])).toMatchObject({
      kind: "body",
      sizeMm: [40, 20, 10],
    });
  });
});

describe("a newer design", () => {
  test("stops the run before it, which has no answer, and uses what that built", async () => {
    const engine = new OtherEngine();
    // It looks for something newer after every step.
    const builder = new Builder(engine, types, { workFor: 0 });
    const older = builder.build(slotted);
    const newer = builder.build(sized(slotted, "slot", "20 mm"));
    expect(await older).toBeUndefined();
    expect((await newer)?.ok).toBe(true);
    const plain = await builder.build(slotted);
    expect(plain).toEqual((await setUp().build(slotted)).built);
    expect(engine.held).toBe(2);
  });

  test("does not mix with one that started at the same moment", async () => {
    const builder = new Builder(new OtherEngine(), types);
    const older = builder.build(slotted);
    const newer = builder.build(sized(slotted, "width", "70 mm"));
    expect(await older).toBeUndefined();
    expect(await newer).toEqual((await setUp().build(sized(slotted, "width", "70 mm"))).built);
  });

  test("replaces one that was built but not drawn", async () => {
    const builder = new Builder(new OtherEngine(), types, { workFor: 0 });
    const older = builder.build(slotted);
    for (let turn = 0; turn < slotted.steps.length; turn += 1) await new Promise((done) => setTimeout(done));
    const newer = builder.build({ ...slotted, steps: [] });
    expect(await older).toBeUndefined();
    expect(await newer).toEqual({ ok: true, bodies: [] });
  });
});

describe("a fault in the program is not a failed step", () => {
  const build = (design: Design, extra = kinds) => new Builder(new OtherEngine(), new StepTypes(extra)).build(design);

  test("when a step makes a body under another step's name", async () => {
    const liar = buildStep({
      type: "liar",
      version: 1,
      fields: {},
      run: (_input, { bodies, body }) => ({
        bodies: new Map(bodies).set("s_other/1", body.call({ bodies }, { kind: "body", body: "s_plate/1" })),
      }),
    });
    const step = { ...sketched("s_liar", "0 mm", "1 mm"), type: "liar", input: {} };
    await expect(build(withSteps(step), [...kinds, liar])).rejects.toThrow("under another step's name");
  });

  test("when it is given a design that commands and files cannot make", async () => {
    await expect(build(sized(slotted, "width", "nothing"))).rejects.toThrow("parameter");
    await expect(build(withSteps(sketched("s_odd1", "1 mm +", "1 mm")))).rejects.toThrow("formula");
    await expect(build(slotted, [])).rejects.toThrow("not available");
  });
});
