import type { Design, Parameter, Step } from "./design";
import { namesIn } from "./formula/evaluate";
import type { StepTypes } from "./step-types";

export type ParameterUse =
  | { readonly kind: "parameter"; readonly parameter: Parameter }
  | { readonly kind: "step"; readonly step: Step; readonly field: string; readonly text: string };

/** Direct references, including every separately authored field of the same step. */
export function parameterUses({ parameters, steps }: Design, name: string, types: StepTypes): readonly ParameterUse[] {
  const uses: ParameterUse[] = [];
  for (const parameter of parameters)
    if (namesIn(parameter.value).has(name)) uses.push({ kind: "parameter", parameter });
  for (const step of steps)
    for (const leaf of types.leaves(step))
      if (leaf.kind === "formula" && namesIn(leaf.text).has(name))
        uses.push({ kind: "step", step, field: leaf.field, text: leaf.text });
  return uses;
}
