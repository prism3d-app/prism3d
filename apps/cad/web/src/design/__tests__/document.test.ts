import { describe, expect, test } from "bun:test";
import { EMPTY_DESIGN, MAX_STEPS } from "../design";
import { readDesign, writeDesign } from "../document";
import { StepTypes } from "../step-types";
import { block, outline, plate, types } from "./fixtures";

const saved = () => JSON.parse(writeDesign(plate));

test("a saved design opens the same", () => {
  expect(readDesign(writeDesign(plate), types)).toEqual({ status: "ready", design: plate, unavailable: [] });
  expect(readDesign(writeDesign(EMPTY_DESIGN), types)).toEqual({
    status: "ready",
    design: EMPTY_DESIGN,
    unavailable: [],
  });
});

test("the order of the fields in a file makes no difference to what is saved next", () => {
  const { units, steps, ...rest } = saved();
  const [first, { input, ...second }] = steps;
  const shuffled = {
    ...rest,
    steps: [first, { input: Object.fromEntries(Object.entries(input).reverse()), ...second }],
    units,
  };
  const read = readDesign(JSON.stringify(shuffled), types);
  expect(read.status === "ready" && writeDesign(read.design)).toBe(writeDesign(plate));
});

test("a step this page cannot run is kept exactly, whatever it holds", () => {
  const input = { depth: [1, { unit: "furlong" }, null], from: "somewhere" };
  const file = saved();
  file.steps.push({ ...file.steps[1], id: "s_plug", type: "acme/emboss", version: 7, input });
  const read = readDesign(JSON.stringify(file), types);
  expect(read.status === "ready" && [read.unavailable, read.design.steps[2]?.input]).toEqual([["s_plug"], input]);
  expect(read.status === "ready" && JSON.parse(writeDesign(read.design))).toEqual(file);
});

test("a step of a newer version is not read as the version this page knows", () => {
  const older = new StepTypes([{ type: "outline", version: 1, fields: { size: { kind: "formula", of: "length" } } }]);
  const read = readDesign(writeDesign(plate), older);
  expect(read.status === "ready" && read.unavailable).toEqual([block]);
});

test("a design with a broken step still opens, so it can be repaired", () => {
  const file = { ...saved(), steps: [saved().steps[1]] };
  expect(readDesign(JSON.stringify(file), types).status).toBe("ready");
});

test("a file from a newer Prism3D says so", () => {
  expect(readDesign(JSON.stringify({ ...saved(), version: 2, shapes: [] }), types)).toEqual({
    status: "newer",
    version: 2,
  });
});

test.each(["", "{", "null", "[]", '"prism3d.design"', '{"format":"other","version":1}'])(
  "%j is not a design",
  (text) => {
    expect(readDesign(text, types)).toEqual({ status: "not-a-design" });
  },
);

describe("a damaged design is refused, and says where", () => {
  const [first, second] = plate.steps;
  const [parameter] = plate.parameters;
  const cases: readonly [string, object, string][] = [
    ["no version", { version: undefined }, "version"],
    ["an unknown field", { script: "x" }, "script"],
    ["units it does not know", { units: "miles" }, "units"],
    ["steps that are not a list", { steps: {} }, "steps"],
    ["a step that is not a record", { steps: [first, 5] }, "steps.1"],
    ["a step without a type", { steps: [{ ...first, type: undefined }] }, "steps.0.type"],
    ["a step with a wrong input", { steps: [{ ...first, input: { size: 4 } }] }, "steps.0.input.size"],
    ["a step with no input", { steps: [{ ...first, input: [] }] }, "steps.0.input"],
    ["two steps with one ID", { steps: [first, { ...second, id: outline }], bodies: [] }, "steps"],
    ["too many steps", { steps: Array.from({ length: MAX_STEPS + 1 }, () => first) }, "steps"],
    ["a parameter with a wrong name", { parameters: [{ ...parameter, name: "a b" }] }, "parameters.0.name"],
    [
      "two parameters with one name",
      { parameters: [parameter, { ...parameter, id: "p_other", name: "WALL" }] },
      "parameters",
    ],
    ["two parameters with one ID", { parameters: [parameter, { ...parameter, name: "other" }] }, "parameters"],
    ["a parameter formula that fails", { parameters: [{ ...parameter, value: "wall" }] }, "p_wall"],
    ["a step formula that fails", { parameters: [] }, `${outline}.input.size`],
    ["a body of no step", { bodies: [{ id: "s_none/1", name: "Lid" }] }, "bodies"],
    ["a body named twice", { bodies: [...plate.bodies, ...plate.bodies] }, "bodies"],
    ["a body without a name", { bodies: [{ id: `${block}/1`, name: "" }] }, "bodies.0.name"],
  ];
  test.each(cases)("%s", (_name, change, field) => {
    expect(readDesign(JSON.stringify({ ...saved(), ...change }), types)).toEqual({ status: "damaged", field });
  });
});
