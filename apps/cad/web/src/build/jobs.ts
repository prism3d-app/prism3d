import type { Design, Step } from "../design/design";
import { type Input, type Leaf, rewriteFormulas } from "../design/fields";
import { evaluate, type Values } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import type { SourceReader } from "../design/source-files";
import type { StepTypes } from "../design/step-types";
import type { BuildStep } from "./build-step";

/** Two jobs with the same key make the same thing from the same start. */
export interface Job {
  readonly id: string;
  readonly key: string;
  readonly kind: BuildStep;
  readonly input: Input;
  readonly leaves: readonly Leaf[];
}

function worthOf(formula: string, of: Parameters<typeof evaluate>[1], values: Values) {
  const result = evaluate(formula, of, values);
  if (!result.ok) throw new Error(`A formula could not be worked out: ${result.problem.reason}`);
  return result.value;
}

function job(step: Step, types: StepTypes<BuildStep>, values: Values, files: SourceReader | undefined): Job {
  const { id, type, version } = step;
  const kind = types.find(step);
  if (!kind) throw new Error(`Step type ${type} ${version} is not available`);
  const input = rewriteFormulas(kind.fields, step.input, (formula, of) => worthOf(formula, of, values));
  const leaves = types.leaves(step);
  // The digest is in the input. Availability can change without changing that digest.
  const missing = leaves.flatMap((leaf) =>
    leaf.kind === "attachment" && !files?.has(leaf.digest) ? [leaf.field] : [],
  );
  return { id, key: JSON.stringify([id, type, version, input, missing]), kind, input, leaves };
}

/** A rebuild can reuse the unchanged prefix after formulas and attachment availability are checked. */
export function jobsFor({ parameters, steps }: Design, types: StepTypes<BuildStep>, files: SourceReader | undefined) {
  const worked = parameterValues(parameters);
  if (!worked.ok) throw new Error(`A parameter could not be worked out: ${worked.problem.reason}`);
  return steps.filter(({ enabled }) => enabled).map((step) => job(step, types, worked.values, files));
}
