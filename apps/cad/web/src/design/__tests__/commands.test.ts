import { describe, expect, test } from "bun:test";
import { apply, type Command, MAX_GROUP } from "../apply";
import { type Design, MAX_PARAMETERS, MAX_STEPS } from "../design";
import { readInput } from "../fields";
import type { Refusal } from "../refusal";
import { StepTypes } from "../step-types";
import { block, counter, open, outline, plate, send, types, wall } from "./fixtures";

const context = { types, by: "person", newId: counter() } as const;

function after(command: Command, design = plate): Design {
  const outcome = apply(design, command, context);
  if (!outcome.ok) throw new Error(`Refused: ${JSON.stringify(outcome.refusal)}`);
  return outcome.value.design;
}

function refusal(command: unknown, design = plate): Refusal | undefined {
  const outcome = apply(design, command, context);
  return outcome.ok ? undefined : outcome.refusal;
}

const stepIds = (design: Design) => design.steps.map(({ id }) => id);
const parameterNames = (design: Design) => design.parameters.map(({ name }) => name);
const inputOf = (design: Design, id: string) => design.steps.find((step) => step.id === id)?.input;

describe("parameters", () => {
  test("are added where asked, with a new ID", () => {
    const history = open(plate);
    const added = send(history, {
      type: "parameter.add",
      name: "gap",
      kind: "length",
      value: "wall / 4",
      before: wall,
    });
    expect(added).toEqual({ ok: true, value: ["p_0001"] });
    expect(history.state.design.parameters[0]).toEqual({
      id: "p_0001",
      name: "gap",
      kind: "length",
      value: "wall / 4",
      note: "",
    });
  });

  test("keep what a change leaves out", () => {
    const [changed] = after({ type: "parameter.change", parameter: wall, note: "Case walls" }).parameters;
    expect(changed).toEqual({ id: wall, name: "wall", kind: "length", value: "2 mm", note: "Case walls" });
  });

  test("are renamed in every formula at once", () => {
    const gap = after({ type: "parameter.add", name: "gap", kind: "length", value: "wall / 4" });
    const renamed = after({ type: "parameter.change", parameter: wall, name: "side", value: "3 mm" }, gap);
    expect(renamed.parameters.map(({ name, value }) => [name, value])).toEqual([
      ["side", "3 mm"],
      ["gap", "side / 4"],
    ]);
    expect(inputOf(renamed, outline)).toEqual({ size: "side * 10" });
    expect(inputOf(renamed, block)?.["height"]).toBe("side * 5");
  });

  test("move, and are removed once nothing uses them", () => {
    const gap = after({ type: "parameter.add", id: "p_gap0", name: "gap", kind: "length", value: "1 mm" });
    expect(parameterNames(after({ type: "parameter.move", parameter: "p_gap0", before: wall }, gap))).toEqual([
      "gap",
      "wall",
    ]);
    expect(parameterNames(after({ type: "parameter.move", parameter: wall }, gap))).toEqual(["gap", "wall"]);
    expect(parameterNames(after({ type: "parameter.remove", parameter: "p_gap0" }, gap))).toEqual(["wall"]);
  });

  test("in use cannot be removed, and what uses them is listed", () => {
    const gap = after({ type: "parameter.add", id: "p_gap0", name: "gap", kind: "length", value: "wall / 4" });
    const used = { code: "in-use", steps: [outline, block], parameters: ["p_gap0"] } as const;
    expect(refusal({ type: "parameter.remove", parameter: wall }, gap)).toEqual(used);
    // Nothing would know what size to use, so this cannot be waved through.
    expect(refusal({ type: "parameter.remove", parameter: wall, allowBroken: true }, gap)).toEqual({
      code: "invalid",
      field: "allowBroken",
    });
  });

  const add = { type: "parameter.add", name: "gap", kind: "length", value: "1 mm" };
  const cases: readonly [string, unknown, Refusal][] = [
    ["a name that differs only in capitals", { ...add, name: "Wall" }, { code: "invalid", field: "name" }],
    ["a unit as a name", { ...add, name: "mm" }, { code: "invalid", field: "name" }],
    ["an ID already in use", { ...add, id: wall }, { code: "invalid", field: "id" }],
    ["a place that does not exist", { ...add, before: "p_none" }, { code: "not-found", field: "before" }],
    ["a formula without its unit", { ...add, value: "1" }, { code: "formula", field: "value", reason: "kind", at: 0 }],
    [
      "a formula that uses itself",
      { ...add, value: "gap" },
      { code: "formula", field: "value", reason: "cycle", at: 0 },
    ],
    [
      "a parameter that does not exist",
      { type: "parameter.change", parameter: "p_none", value: "1 mm" },
      { code: "not-found", field: "parameter" },
    ],
    [
      "moving one that does not exist",
      { type: "parameter.move", parameter: "p_none" },
      { code: "not-found", field: "parameter" },
    ],
    [
      "removing one that does not exist",
      { type: "parameter.remove", parameter: "p_none" },
      { code: "not-found", field: "parameter" },
    ],
    [
      "a change of kind that breaks a step",
      { type: "parameter.change", parameter: wall, kind: "angle", value: "2 deg" },
      { code: "formula", field: "input.size", reason: "kind", at: 0, step: outline },
    ],
  ];
  test.each(cases)("refuse %s", (_name, command, expected) => {
    expect(refusal(command)).toEqual(expected);
  });
});

describe("a change to a parameter", () => {
  test("a rename with an edited self-reference is still a cycle under the new name", () => {
    expect(refusal({ type: "parameter.change", parameter: wall, name: "thickness", value: "wall * 2" })).toEqual({
      code: "formula",
      field: "value",
      reason: "cycle",
      at: 0,
    });
  });

  test("says which other parameter it would break", () => {
    const ratio = after({ type: "parameter.add", id: "p_ratio", name: "ratio", kind: "number", value: "4 mm / wall" });
    expect(refusal({ type: "parameter.change", parameter: wall, value: "0 mm" }, ratio)).toEqual({
      code: "formula",
      field: "value",
      reason: "not-finite",
      at: 0,
      parameter: "p_ratio",
    });
  });

  test("is blamed for a circle it makes, not the parameters already there", () => {
    const thin = { type: "parameter.add", name: "thin", kind: "length", value: "wall / 2", before: wall } as const;
    expect(refusal({ type: "parameter.change", parameter: wall, value: "thin * 2" }, after(thin))).toEqual({
      code: "formula",
      field: "value",
      reason: "cycle",
      at: 0,
    });
  });

  test("cannot be renamed to one that exists", () => {
    const gap = after({ type: "parameter.add", name: "gap", kind: "length", value: "1 mm" });
    expect(refusal({ type: "parameter.change", parameter: wall, name: "gap" }, gap)).toEqual({
      code: "invalid",
      field: "name",
    });
  });
});

const input = { from: { kind: "step", step: outline }, height: "4 mm", result: "join" };
const raise = { type: "step.add", step: "raise", name: "Rim", input } as const;

describe("steps", () => {
  test("are added with the newest version of their type and who made them", () => {
    const history = open(plate);
    expect(send(history, raise, "agent")).toEqual({ ok: true, value: ["s_0001"] });
    expect(history.state.design.steps.at(-1)).toEqual({
      id: "s_0001",
      type: "raise",
      version: 2,
      name: "Rim",
      enabled: true,
      madeBy: "agent",
      input,
    });
  });

  test("keep their maker, version and the rest when changed", () => {
    const step = plate.steps[1];
    if (!step) throw new Error("the plate has two steps");
    const changed = after({ type: "step.change", step: block, name: "Base", input: { ...step.input, height: "9 mm" } });
    expect(changed.steps[1]).toEqual({ ...step, name: "Base", input: { ...step.input, height: "9 mm" } });
  });

  test("upgrade explicitly with replacement input, keeping the step ID and undo restoring its format", () => {
    const step = plate.steps[1];
    if (!step) throw new Error("Missing test step");
    const old = { ...step, version: 1, input: { from: input.from, height: input.height } };
    const design = { ...plate, steps: [plate.steps[0], old].filter((entry) => entry !== undefined) };
    const history = open(design);
    const change = { type: "step.change", step: block, version: 2, input } as const;
    expect(send(history, change)).toEqual({ ok: true, value: [] });
    expect(history.state.design.steps[1]).toEqual({ ...old, version: 2, input });
    history.undo();
    expect(history.state.design.steps[1]).toEqual(old);
    expect(refusal({ ...change, input: undefined }, design)).toEqual({ code: "invalid", field: "version" });
    expect(refusal({ ...change, version: 3 }, design)).toEqual({ code: "invalid", field: "version" });
    expect(refusal({ ...change, input: old.input }, design)).toEqual({ code: "invalid", field: "input.result" });
    expect(refusal({ ...change, version: 1 })).toEqual({ code: "invalid", field: "version" });
  });

  test("are saved the same whatever order their fields were sent in", () => {
    const shuffled = { result: "join", height: "4 mm", from: { step: outline, kind: "step" } };
    const sent = after({ ...raise, id: "s_same", input });
    expect(JSON.stringify(after({ ...raise, id: "s_same", input: shuffled }))).toBe(JSON.stringify(sent));
  });

  test("hold nothing for an optional field that was left out", () => {
    const fields = types.latest("raise")?.fields ?? {};
    expect(readInput(fields, { ...input, through: undefined })).toStrictEqual({ ok: true, value: input });
  });

  test("take optional and repeated fields, whose formulas are checked too", () => {
    const copies = [{ count: "3", turn: "120 deg" }];
    const added = after({ ...raise, id: "s_copy", input: { ...input, through: true, copies } });
    expect(inputOf(added, "s_copy")).toEqual({ ...input, through: true, copies });
    const wrong = { ...input, copies: [...copies, { count: "3 mm", turn: "1 deg" }] };
    expect(refusal({ ...raise, input: wrong })).toEqual({
      code: "formula",
      field: "input.copies.1.count",
      reason: "kind",
      at: 0,
    });
    const renamed = after({ type: "parameter.add", id: "p_turns", name: "turns", kind: "number", value: "3" });
    const uses = after(
      { ...raise, id: "s_copy", input: { ...input, copies: [{ count: "turns", turn: "9 deg" }] } },
      renamed,
    );
    const again = after({ type: "parameter.change", parameter: "p_turns", name: "around" }, uses);
    expect(inputOf(again, "s_copy")?.["copies"]).toEqual([{ count: "around", turn: "9 deg" }]);
  });

  test("can use an item, a body or the origin", () => {
    const from = (reference: object) => refusal({ ...raise, input: { ...input, from: reference } });
    expect(from({ kind: "item", step: outline, item: "line_1" })).toBeUndefined();
    expect(from({ kind: "body", body: `${block}/1` })).toBeUndefined();
    expect(from({ kind: "origin", name: "xy" })).toBeUndefined();
    expect(from({ kind: "origin", name: "w" })).toEqual({ code: "invalid", field: "input.from" });
  });
});

describe("a step command is refused for", () => {
  const cases: readonly [string, unknown, Refusal][] = [
    ["an unknown type", { ...raise, step: "explode" }, { code: "invalid", field: "step" }],
    ["a blank name", { ...raise, name: " " }, { code: "invalid", field: "name" }],
    ["an ID already in use", { ...raise, id: block }, { code: "invalid", field: "id" }],
    ["no input", { type: "step.add", step: "raise", name: "Rim" }, { code: "invalid", field: "input" }],
    ["input that is not a record", { ...raise, input: "4 mm" }, { code: "invalid", field: "input" }],
    [
      "a field the type does not have",
      { ...raise, input: { ...input, script: "x" } },
      { code: "invalid", field: "input.script" },
    ],
    [
      "a missing field",
      { ...raise, input: { ...input, height: undefined } },
      { code: "invalid", field: "input.height" },
    ],
    [
      "a choice the type does not offer",
      { ...raise, input: { ...input, result: "melt" } },
      { code: "invalid", field: "input.result" },
    ],
    [
      "a flag that is not one",
      { ...raise, input: { ...input, through: "yes" } },
      { code: "invalid", field: "input.through" },
    ],
    [
      "a list that is too short",
      { ...raise, input: { ...input, copies: [] } },
      { code: "invalid", field: "input.copies" },
    ],
    [
      "a wrong item in a list",
      { ...raise, input: { ...input, copies: [{ count: 3, turn: "1 deg" }] } },
      { code: "invalid", field: "input.copies.0.count" },
    ],
    [
      "a reference that is not one",
      { ...raise, input: { ...input, from: { kind: "step", step: "../x" } } },
      { code: "invalid", field: "input.from" },
    ],
    [
      "a reference to nothing",
      { ...raise, input: { ...input, from: { kind: "step", step: "s_none" } } },
      { code: "not-found", field: "input.from" },
    ],
    ["using a later step", { ...raise, before: outline }, { code: "order", field: "input.from", step: outline }],
    ["a place that does not exist", { ...raise, before: "s_none" }, { code: "not-found", field: "before" }],
    [
      "changing one that does not exist",
      { type: "step.change", step: "s_none", name: "A" },
      { code: "not-found", field: "step" },
    ],
    ["moving one that does not exist", { type: "step.move", step: "s_none" }, { code: "not-found", field: "step" }],
    [
      "moving one to nowhere",
      { type: "step.move", step: block, before: "s_none" },
      { code: "not-found", field: "before" },
    ],
    ["removing one that does not exist", { type: "step.remove", step: "s_none" }, { code: "not-found", field: "step" }],
    [
      "pointing a step at itself",
      { type: "step.change", step: block, input: { ...input, from: { kind: "body", body: `${block}/1` } } },
      { code: "order", field: "input.from", step: block },
    ],
    [
      "changing input to something wrong",
      { type: "step.change", step: outline, input: { size: 4 } },
      { code: "invalid", field: "input.size" },
    ],
  ];
  test.each(cases)("%s", (_name, command, expected) => {
    expect(refusal(command)).toEqual(expected);
  });
});

describe("steps that depend on each other", () => {
  const breaking = {
    "removing what a later step uses": { type: "step.remove", step: outline },
    "moving a step after one that uses it": { type: "step.move", step: outline },
    "moving a step before what it uses": { type: "step.move", step: block, before: outline },
    "turning off what a later step uses": { type: "step.change", step: outline, enabled: false },
  } as const;
  test.each(Object.entries(breaking))("%s lists what would break, and is done once accepted", (_name, command) => {
    expect(refusal(command)).toEqual({ code: "in-use", steps: [block], parameters: [] });
    expect(refusal({ ...command, allowBroken: true })).toBeUndefined();
  });

  test("are all listed, even when they only need a step that breaks", () => {
    const next = after({ ...raise, id: "s_next", input: { ...input, from: { kind: "body", body: `${block}/1` } } });
    const remove = { type: "step.remove", step: outline } as const;
    expect(refusal(remove, next)).toEqual({ code: "in-use", steps: [block, "s_next"], parameters: [] });
  });

  test("move and leave when nothing breaks", () => {
    const other = after({ type: "step.add", id: "s_other", step: "outline", name: "Other", input: { size: "1 mm" } });
    expect(stepIds(after({ type: "step.move", step: "s_other", before: outline }, other))).toEqual([
      "s_other",
      outline,
      block,
    ]);
    expect(stepIds(after({ type: "step.remove", step: "s_other" }, other))).toEqual([outline, block]);
  });

  test("cannot start using one that is turned off", () => {
    const off = after({ type: "step.change", step: outline, enabled: false, allowBroken: true });
    expect(refusal(raise, off)).toEqual({ code: "order", field: "input.from", step: outline });
  });

  test("take the names of their bodies with them", () => {
    expect(after({ type: "step.remove", step: block }).bodies).toEqual([]);
  });

  test("a broken step can be renamed and repaired, and its lost source is never replaced by chance", () => {
    const broken = after({ type: "step.remove", step: outline, allowBroken: true });
    expect(after({ type: "step.change", step: block, name: "Later" }, broken).steps[0]?.name).toBe("Later");
    const reused = {
      type: "step.add",
      id: outline,
      step: "outline",
      name: "New",
      input: { size: "1 mm" },
      before: block,
    };
    expect(refusal(reused, broken)).toEqual({ code: "invalid", field: "id" });
    const added = after(
      { type: "step.add", id: "s_new0", step: "outline", name: "New", input: { size: "1 mm" }, before: block },
      broken,
    );
    const repaired = { ...plate.steps[1]?.input, from: { kind: "step", step: "s_new0" } };
    expect(refusal({ type: "step.change", step: block, input: repaired }, added)).toBeUndefined();
  });

  test("a change to a broken step's other fields is not refused for what was already lost", () => {
    const broken = after({ type: "step.remove", step: outline, allowBroken: true });
    const taller = { ...plate.steps[1]?.input, height: "50 mm" };
    expect(refusal({ type: "step.change", step: block, input: taller }, broken)).toBeUndefined();
  });
});

describe("bodies and units", () => {
  test("a body is named and renamed", () => {
    const lid = after({ type: "body.rename", body: `${block}/2`, name: "Lid" });
    expect(after({ type: "body.rename", body: `${block}/1`, name: "Case" }, lid).bodies).toEqual([
      { id: `${block}/2`, name: "Lid" },
      { id: `${block}/1`, name: "Case" },
    ]);
    expect(refusal({ type: "body.rename", body: "s_none/1", name: "Lid" })).toEqual({
      code: "not-found",
      field: "body",
    });
  });

  test("changing the units changes no size", () => {
    expect(after({ type: "design.units", units: "in" })).toEqual({ ...plate, units: "in" });
  });
});

describe("a group", () => {
  const outer: Command = {
    type: "group",
    commands: [
      { type: "parameter.add", name: "gap", kind: "length", value: "1 mm" },
      { type: "step.add", id: "s_ring", step: "outline", name: "Ring", input: { size: "gap * 4" } },
      {
        type: "step.add",
        step: "raise",
        name: "Rim",
        input: { from: { kind: "step", step: "s_ring" }, height: "gap", result: "new" },
      },
    ],
  };

  test("applies in order, and one undo reverses it", () => {
    const history = open(plate);
    expect(send(history, outer)).toEqual({ ok: true, value: ["p_0001", "s_ring", "s_0002"] });
    history.undo();
    expect(history.state.design).toEqual(plate);
  });

  test("with one bad command changes nothing and says which it was", () => {
    const history = open(plate);
    const bad = { type: "step.change", step: outline, input: { size: "5" } } as const;
    expect(send(history, { ...outer, commands: [...outer.commands, bad] })).toEqual({
      ok: false,
      refusal: { code: "formula", field: "input.size", reason: "kind", at: 0, command: 3 },
    });
    expect(history.state).toEqual({ number: 1, design: plate });
  });

  test("says where a formula elsewhere broke, and which command broke it", () => {
    const turned = { type: "parameter.change", parameter: wall, kind: "angle", value: "2 deg" } as const;
    expect(refusal({ type: "group", commands: [turned] })).toEqual({
      code: "formula",
      field: "input.size",
      reason: "kind",
      at: 0,
      step: outline,
      command: 0,
    });
  });

  test("is refused when empty, too long or nested", () => {
    const units = { type: "design.units", units: "in" };
    expect(refusal({ type: "group", commands: [] })).toEqual({ code: "invalid", field: "commands" });
    const many = Array.from({ length: MAX_GROUP + 1 }, () => units);
    expect(refusal({ type: "group", commands: many })).toEqual({ code: "invalid", field: "commands" });
    expect(refusal({ type: "group", commands: [units, { type: "group", commands: [units] }] })).toEqual({
      code: "invalid",
      field: "type",
      command: 1,
    });
    expect(refusal({ type: "group", commands: [units, null] })).toEqual({ code: "invalid", field: "", command: 1 });
    expect(refusal({ type: "group", commands: [{ type: "step.remove", step: outline }] })).toEqual({
      code: "in-use",
      steps: [block],
      parameters: [],
      command: 0,
    });
  });
});

describe("a command that makes no sense", () => {
  const cases: readonly [unknown, string][] = [
    [null, ""],
    ["step.remove", ""],
    [{}, "type"],
    [{ type: "constructor" }, "type"],
    [{ type: "design.units", units: "miles" }, "units"],
    [{ type: "design.units", units: "in", by: "person" }, "by"],
  ];
  test.each(cases)("%j is refused", (command, field) => {
    expect(refusal(command)).toEqual({ code: "invalid", field });
  });
});

test("a design stops growing at its limits", () => {
  const parameters = Array.from({ length: MAX_PARAMETERS }, (_, at) => ({
    id: `p_n${String(at).padStart(4, "0")}`,
    name: `n${at}`,
    kind: "number" as const,
    value: "1",
    note: "",
  }));
  const step = plate.steps[0];
  if (!step) throw new Error("the plate has two steps");
  const steps = Array.from({ length: MAX_STEPS }, (_, at) => ({ ...step, id: `s_n${String(at).padStart(4, "0")}` }));
  const full = { ...plate, parameters: [...plate.parameters, ...parameters.slice(1)], steps };
  expect(refusal({ type: "parameter.add", name: "more", kind: "number", value: "1" }, full)).toEqual({
    code: "too-large",
  });
  expect(refusal({ type: "step.add", step: "outline", name: "More", input: { size: "1 mm" } }, full)).toEqual({
    code: "too-large",
  });
});

test("a design with a step this page cannot run is not changed at all", () => {
  const without = new StepTypes([{ type: "outline", version: 1, fields: { size: { kind: "formula", of: "length" } } }]);
  const outcome = apply(plate, { type: "design.units", units: "in" }, { ...context, types: without });
  expect(outcome).toEqual({ ok: false, refusal: { code: "unavailable", steps: [block] } });
});

test("a step type cannot be listed twice", () => {
  const type = { type: "outline", version: 1, fields: {} };
  expect(() => new StepTypes([type, type])).toThrow(Error);
});
