import { EMPTY_DESIGN, type Json, type Step } from "../../design/design";
import { StepTypes } from "../../design/step-types";
import { circle } from "../../engine/__tests__/model";
import { buildStep } from "../build-step";
import { kinds, raised, sketched } from "./steps";

const cylinder = buildStep({
  type: "cylinder",
  version: 1,
  fields: { height: { kind: "formula", of: "length" } },
  run: ({ height }, site) => ({
    bodies: new Map(site.bodies).set(`${site.step}/1`, site.engine.extrude(site.step, circle(0, 0, 10), height)),
  }),
});

const mount = buildStep({
  type: "mount",
  version: 1,
  fields: {
    fixings: {
      kind: "list",
      min: 2,
      max: 2,
      of: {
        kind: "group",
        fields: { on: { kind: "reference", to: ["face"] }, offset: { kind: "formula", of: "length" } },
      },
    },
  },
  run: ({ fixings }, site) => {
    for (const { on } of fixings.toReversed()) site.find(on);
    return {};
  },
});

const duplicate = buildStep({
  type: "duplicate",
  version: 1,
  fields: { of: { kind: "reference", to: ["body"] } },
  run: ({ of }, site) => ({ bodies: new Map(site.bodies).set(`${site.step}/1`, site.body(of)) }),
});

export const repairTypes = new StepTypes([...kinds, cylinder, mount, duplicate]);

const step = (id: string, type: string, input: Step["input"]): Step => ({
  id,
  type,
  input,
  version: 1,
  enabled: true,
  madeBy: "person",
  name: id,
});

export const cap = { kind: "face", face: "s_tube/end" };
export const bottom = { kind: "face", face: "s_tube/start" };
const gone = { kind: "face", face: "s_tube/side/gone" };
export const mounted = (face: Json = gone, first: Json = cap) =>
  step("s_mount", "mount", {
    fixings: [
      { on: first, offset: "1 mm" },
      { on: face, offset: "2 * 3 mm" },
    ],
  });

export const repairTarget = { step: "s_mount", field: "input.fixings.1.on" };
export const tube = (height = "10 mm") => step("s_tube", "cylinder", { height });
const later = [sketched("s_pad0", "25 mm", "10 mm"), raised("s_pad1", "s_pad0", "5 mm")];
export const workingDesign = { ...EMPTY_DESIGN, steps: [tube(), mounted(bottom), ...later] };
export const brokenDesign = { ...EMPTY_DESIGN, steps: [tube("15 mm"), mounted(), ...later] };
export const coincidentDesign = {
  ...EMPTY_DESIGN,
  steps: [tube(), step("s_copy", "duplicate", { of: { kind: "body", body: "s_tube/1" } }), ...later, mounted()],
};
