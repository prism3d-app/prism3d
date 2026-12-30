import {
  isBodyId,
  isFlag,
  isGiven,
  isLabel,
  isText,
  isVersion,
  MAX_BODY_NAMES,
  oneOf,
  optional,
} from "@prism3d/shared/cad/shape";
import { type Change, type Context, changed, command, placed, replace, without } from "./change";
import { brokenSteps } from "./checks";
import { bodyStep, type Design, isStepId, MAX_STEPS, type Step } from "./design";
import type { Leaf } from "./fields";
import { type Reference, sameReference, sourcesOf, stepsNamedBy } from "./references";
import { invalid, type Outcome, refuse } from "./refusal";
import { readStepInput, type StepTypes } from "./step-types";

const missing = refuse({ code: "not-found", field: "step" });

const find = ({ steps }: Design, id: string) => steps.find((step) => step.id === id);

const references = (leaves: readonly Leaf[]) =>
  leaves.flatMap((leaf) => (leaf.kind === "reference" ? [{ field: leaf.field, reference: leaf.reference }] : []));

/** An ID that something still points at would quietly repair it with the wrong step. */
function isUsed({ steps }: Design, id: string, types: StepTypes) {
  return steps.some(
    (step) =>
      step.id === id || references(types.leaves(step)).some(({ reference }) => stepsNamedBy(reference).includes(id)),
  );
}

/** A step may only be pointed at something an earlier step makes. What it pointed at before is not checked again. */
function badReference({ steps }: Design, step: Step, before: readonly Reference[], types: StepTypes) {
  const earlier = steps.slice(
    0,
    steps.findIndex(({ id }) => id === step.id),
  );
  for (const { field, reference } of references(types.leaves(step))) {
    if (before.some((other) => sameReference(other, reference))) continue;
    const source = sourcesOf(reference).find((wanted) => !earlier.some(({ id, enabled }) => id === wanted && enabled));
    if (source === undefined) continue;
    const exists = steps.some(({ id }) => id === source);
    return refuse(exists ? { code: "order", field, step: source } : { code: "not-found", field });
  }
  return undefined;
}

/** Refuse a change that breaks steps, unless the sender has seen which and accepts it. */
function unlessBroken(before: Design, after: Design, types: StepTypes, allowed = false): Outcome<Change> {
  if (allowed) return changed(after);
  const already = brokenSteps(before.steps, types);
  const steps = [...brokenSteps(after.steps, types)].filter((id) => !already.has(id));
  return steps.length ? refuse({ code: "in-use", steps, parameters: [] }) : changed(after);
}

function withInput(design: Design, old: Step, step: Step, given: unknown, { types }: Context): Outcome<Change> {
  const type = types.find(step);
  if (!type) return refuse({ code: "unavailable", steps: [step.id] });
  const input = readStepInput(type, given);
  if (!input.ok) return invalid(input.field);
  const next = { ...step, input: input.value };
  const after = { ...design, steps: replace(design.steps, next) };
  const before = references(types.leaves(old)).map(({ reference }) => reference);
  return badReference(after, next, before, types) ?? changed(after);
}

function canUpgrade(old: Step, version: number, input: unknown, types: StepTypes) {
  if (version <= old.version || input === undefined) return false;
  const replacement = types.find({ type: old.type, version });
  return !!replacement && !replacement.fixedFirst;
}

function invalidStepChange(
  old: Step,
  types: StepTypes,
  enabled: boolean | undefined,
  version: number | undefined,
  input: unknown,
) {
  if (types.find(old)?.fixedFirst) {
    if (enabled === false) return "enabled";
    if (input !== undefined) return "input";
  }
  if (version !== undefined && !canUpgrade(old, version, input, types)) return "version";
  return undefined;
}

export const stepCommands = {
  "step.add": command(
    {
      type: oneOf("step.add"),
      id: optional(isStepId),
      step: isText,
      name: isLabel,
      input: isGiven,
      before: optional(isStepId),
    },
    (design, { id: given, step: wanted, name, input: raw, before }, { types, by, newId }) => {
      const id = given ?? newId("s");
      if (isUsed(design, id, types)) return invalid("id");
      if (design.steps.length >= MAX_STEPS) return refuse({ code: "too-large" });
      const type = types.latest(wanted);
      if (!type || type.fixedFirst) return invalid("step");
      const input = readStepInput(type, raw);
      if (!input.ok) return invalid(input.field);
      const { version } = type;
      const step: Step = { id, type: type.type, version, name, enabled: true, madeBy: by, input: input.value };
      const steps = placed(design.steps, step, before);
      if (!steps.ok) return steps;
      if (types.misplacedSeed(steps.value)) return invalid("before");
      const after = { ...design, steps: steps.value };
      return badReference(after, step, [], types) ?? changed(after, id);
    },
  ),
  "step.change": command(
    {
      type: oneOf("step.change"),
      step: isStepId,
      name: optional(isLabel),
      enabled: optional(isFlag),
      input: optional(isGiven),
      version: optional(isVersion),
      allowBroken: optional(isFlag),
    },
    (design, { step: id, name, enabled, input, version, allowBroken }, context) => {
      const old = find(design, id);
      if (!old) return missing;
      const field = invalidStepChange(old, context.types, enabled, version, input);
      if (field) return invalid(field);
      const step = { ...old, version: version ?? old.version, name: name ?? old.name, enabled: enabled ?? old.enabled };
      const named = { ...design, steps: replace(design.steps, step) };
      const after = input === undefined ? changed(named) : withInput(named, old, step, input, context);
      return after.ok ? unlessBroken(design, after.value.design, context.types, allowBroken) : after;
    },
  ),
  "step.move": command(
    { type: oneOf("step.move"), step: isStepId, before: optional(isStepId), allowBroken: optional(isFlag) },
    (design, { step: id, before, allowBroken }, { types }) => {
      const step = find(design, id);
      if (!step) return missing;
      if (types.find(step)?.fixedFirst) return invalid("step");
      const steps = placed(design.steps, step, before);
      if (!steps.ok) return steps;
      if (types.misplacedSeed(steps.value)) return invalid("before");
      return unlessBroken(design, { ...design, steps: steps.value }, types, allowBroken);
    },
  ),
  "step.remove": command(
    { type: oneOf("step.remove"), step: isStepId, allowBroken: optional(isFlag) },
    (design, { step: id, allowBroken }, { types }) => {
      if (!find(design, id)) return missing;
      const bodies = design.bodies.filter((body) => bodyStep(body.id) !== id);
      return unlessBroken(design, { ...design, steps: without(design.steps, id), bodies }, types, allowBroken);
    },
  ),
  "body.rename": command({ type: oneOf("body.rename"), body: isBodyId, name: isLabel }, (design, { body, name }) => {
    if (!find(design, bodyStep(body))) return refuse({ code: "not-found", field: "body" });
    const bodies = [...without(design.bodies, body), { id: body, name }];
    return bodies.length > MAX_BODY_NAMES ? refuse({ code: "too-large" }) : changed({ ...design, bodies });
  }),
};
