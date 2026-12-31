import { isNote, isText, oneOf, optional } from "@prism3d/shared/cad/shape";
import { changed, command, placed, replace, without } from "./change";
import { type Design, isParameterId, MAX_PARAMETERS, type Parameter } from "./design";
import { rewriteFormulas } from "./fields";
import { renameIn } from "./formula/evaluate";
import { isParameterName, sameName } from "./formula/parameters";
import { parameterUses } from "./parameter-uses";
import { invalid, refuse } from "./refusal";
import type { StepTypes } from "./step-types";

const isKind = oneOf("length", "angle", "number");
const missing = refuse({ code: "not-found", field: "parameter" });

const find = ({ parameters }: Design, id: string) => parameters.find((parameter) => parameter.id === id);

const isTaken = ({ parameters }: Design, name: string, own?: string) =>
  parameters.some((parameter) => parameter.id !== own && sameName(parameter.name, name));

/** The design with every formula that uses the name changed to the new one. */
function renamed(design: Design, from: string, to: string, types: StepTypes): Design {
  if (from === to) return design;
  const rewrite = (formula: string) => renameIn(formula, from, to);
  return {
    ...design,
    parameters: design.parameters.map((parameter) => ({
      ...parameter,
      name: parameter.name === from ? to : parameter.name,
      value: rewrite(parameter.value),
    })),
    steps: design.steps.map((step) => {
      const type = types.find(step);
      return type ? { ...step, input: rewriteFormulas(type.fields, step.input, rewrite) } : step;
    }),
  };
}

export const parameterCommands = {
  "parameter.add": command(
    {
      type: oneOf("parameter.add"),
      id: optional(isParameterId),
      name: isParameterName,
      kind: isKind,
      value: isText,
      note: optional(isNote),
      before: optional(isParameterId),
    },
    (design, { id: given, name, kind, value, note = "", before }, { newId }) => {
      const id = given ?? newId("p");
      if (find(design, id)) return invalid("id");
      if (isTaken(design, name)) return invalid("name");
      if (design.parameters.length >= MAX_PARAMETERS) return refuse({ code: "too-large" });
      const parameters = placed<Parameter>(design.parameters, { id, name, kind, value, note }, before);
      return parameters.ok ? changed({ ...design, parameters: parameters.value }, id) : parameters;
    },
  ),
  "parameter.change": command(
    {
      type: oneOf("parameter.change"),
      parameter: isParameterId,
      name: optional(isParameterName),
      kind: optional(isKind),
      value: optional(isText),
      note: optional(isNote),
    },
    (design, { parameter: id, name, kind, value, note }, { types }) => {
      const old = find(design, id);
      if (!old) return missing;
      if (name !== undefined && isTaken(design, name, id)) return invalid("name");
      const next = renamed(design, old.name, name ?? old.name, types);
      const parameter = find(next, id) ?? old;
      return changed({
        ...next,
        parameters: replace(next.parameters, {
          ...parameter,
          kind: kind ?? parameter.kind,
          value: value === undefined ? parameter.value : renameIn(value, old.name, parameter.name),
          note: note ?? parameter.note,
        }),
      });
    },
  ),
  "parameter.move": command(
    { type: oneOf("parameter.move"), parameter: isParameterId, before: optional(isParameterId) },
    (design, { parameter: id, before }) => {
      const parameter = find(design, id);
      if (!parameter) return missing;
      const parameters = placed(design.parameters, parameter, before);
      return parameters.ok ? changed({ ...design, parameters: parameters.value }) : parameters;
    },
  ),
  "parameter.remove": command(
    { type: oneOf("parameter.remove"), parameter: isParameterId },
    (design, { parameter: id }, { types }) => {
      const parameter = find(design, id);
      if (!parameter) return missing;
      const used = parameterUses(design, parameter.name, types);
      if (used.length)
        return refuse({
          code: "in-use",
          parameters: used.flatMap((use) => (use.kind === "parameter" ? [use.parameter.id] : [])),
          steps: [...new Set(used.flatMap((use) => (use.kind === "step" ? [use.step.id] : [])))],
        });
      return changed({ ...design, parameters: without(design.parameters, id) });
    },
  ),
};
