import {
  bodyShape,
  type Check,
  FORMAT,
  isFlag,
  isLabel,
  isList,
  isNote,
  isRecord,
  isText,
  isVersion,
  MAX_BODY_NAMES,
  oneOf,
  readShape,
  VERSION,
} from "@prism3d/shared/cad/shape";
import { badFormula } from "./checks";
import {
  type BodyName,
  bodyStep,
  type Design,
  isParameterId,
  isStepId,
  MAX_PARAMETERS,
  MAX_STEPS,
  type Parameter,
  type Step,
} from "./design";
import { evaluationType } from "./evaluation";
import type { Input } from "./fields";
import { isParameterName } from "./formula/parameters";
import { readStepInput, type StepTypes } from "./step-types";

/** What `design.json` turned out to be. */
export type ReadDesign =
  | {
      readonly status: "ready";
      readonly design: Design;
      /** Steps this page cannot run. With any of these the design can be viewed but not changed. */
      readonly unavailable: readonly string[];
    }
  /** Made by a newer Prism3D. Only its last result can be shown. */
  | { readonly status: "newer"; readonly version: number }
  | { readonly status: "not-a-design" }
  /** `field` is the first thing wrong with it. */
  | { readonly status: "damaged"; readonly field: string };

type Read<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly field: string };

const fileShape = {
  format: oneOf(FORMAT),
  version: isVersion,
  units: oneOf("mm", "in"),
  parameters: isList,
  steps: isList,
  bodies: isList,
};

const parameterShape = {
  id: isParameterId,
  name: isParameterName,
  kind: oneOf("length", "angle", "number"),
  value: isText,
  note: isNote,
};

// The text was parsed as JSON, so whatever it holds is JSON.
const isInput: Check<Input> = (value): value is Input => isRecord(value);

const stepShape = {
  id: isStepId,
  type: isLabel,
  version: isVersion,
  name: isLabel,
  enabled: isFlag,
  madeBy: oneOf("person", "agent"),
  input: isInput,
};

function readItems<T>(
  list: string,
  items: readonly unknown[],
  max: number,
  read: (item: unknown) => Read<T>,
): Read<T[]> {
  if (items.length > max) return { ok: false, field: list };
  const values: T[] = [];
  for (const [index, item] of items.entries()) {
    const value = read(item);
    if (!value.ok) return { ok: false, field: `${list}.${index}${value.field && `.${value.field}`}` };
    values.push(value.value);
  }
  return { ok: true, value: values };
}

/** Check known input schemas, even when the executor is unavailable. Unknown steps stay as written. */
function readStep(value: unknown, types: StepTypes): Read<Step> {
  const step = readShape(value, stepShape);
  if (!step.ok) return step;
  const type = evaluationType(step.value) ?? types.find(step.value);
  if (!type) return step;
  const input = readStepInput(type, step.value.input);
  return input.ok ? { ok: true, value: { ...step.value, input: input.value } } : input;
}

const repeats = (values: readonly string[]) => new Set(values).size < values.length;

function disagreement({ parameters, steps, bodies }: Design) {
  if (repeats(parameters.map(({ id }) => id)) || repeats(parameters.map(({ name }) => name.toLowerCase()))) {
    return "parameters";
  }
  const ids = steps.map(({ id }) => id);
  if (repeats(ids)) return "steps";
  const known = new Set(ids);
  return repeats(bodies.map(({ id }) => id)) || bodies.some(({ id }) => !known.has(bodyStep(id)))
    ? "bodies"
    : undefined;
}

function checked(design: Design, types: StepTypes): ReadDesign {
  const field = disagreement(design) ?? types.misplacedSeed(design.steps);
  if (field) return { status: "damaged", field };
  const bad = badFormula(design, types);
  if (bad) return { status: "damaged", field: "parameter" in bad ? bad.parameter : `${bad.step}.${bad.field}` };
  return { status: "ready", design, unavailable: types.unavailable(design.steps) };
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Not JSON, so not a design. The caller says so.
    return undefined;
  }
}

/** Every part on its own. Whether the parts agree is checked after. */
function readParts(file: unknown, types: StepTypes): Read<Design> {
  const shape = readShape(file, fileShape);
  if (!shape.ok) return shape;
  const { units, ...lists } = shape.value;
  const parameters = readItems<Parameter>("parameters", lists.parameters, MAX_PARAMETERS, (item) =>
    readShape(item, parameterShape),
  );
  if (!parameters.ok) return parameters;
  const steps = readItems("steps", lists.steps, MAX_STEPS, (item) => readStep(item, types));
  if (!steps.ok) return steps;
  const bodies = readItems<BodyName>("bodies", lists.bodies, MAX_BODY_NAMES, (item) => readShape(item, bodyShape));
  if (!bodies.ok) return bodies;
  return { ok: true, value: { units, parameters: parameters.value, steps: steps.value, bodies: bodies.value } };
}

/** Read `design.json`. Nothing in it is trusted. */
export function readDesign(text: string, types: StepTypes): ReadDesign {
  const file = parse(text);
  if (!isRecord(file) || file["format"] !== FORMAT) return { status: "not-a-design" };
  if (isVersion(file["version"]) && file["version"] > VERSION) return { status: "newer", version: file["version"] };
  const parts = readParts(file, types);
  return parts.ok ? checked(parts.value, types) : { status: "damaged", field: parts.field };
}

/** The same design always gives the same text. */
export function writeDesign({ units, parameters, steps, bodies }: Design) {
  return `${JSON.stringify({ format: FORMAT, version: VERSION, units, parameters, steps, bodies }, null, 2)}\n`;
}
