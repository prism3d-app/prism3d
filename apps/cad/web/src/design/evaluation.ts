import { digestOf } from "@prism3d/shared/cad/result";
import type { Step } from "./design";
import { accept, invalid, refuse } from "./refusal";
import type { SourceFiles } from "./source-files";
import type { StepType } from "./step-types";

const maxRecipeBytes = 65_536;
const maxOperands = 64;
const attachment = { kind: "attachment" } as const;

/** File envelope, not a registered build step. The recipe is opaque to the document reader. */
export const evaluationEnvelope = {
  type: "evaluation",
  version: 1,
  fields: { recipe: attachment, sources: { kind: "list", of: attachment, min: 0, max: maxOperands } },
} as const satisfies StepType;

export function evaluationType(step: Pick<Step, "type" | "version">) {
  if (step.type === evaluationEnvelope.type && step.version === evaluationEnvelope.version) return evaluationEnvelope;
  return undefined;
}

/** The part of successful SDK provenance needed to bind the exact bytes to native history. */
interface CheckedRecipe {
  readonly recipeSha256: string;
  readonly recipe: { readonly inputs: readonly { readonly sha256: string; readonly bytes: number }[] };
}

function matchesFiles(inputs: CheckedRecipe["recipe"]["inputs"], files: SourceFiles) {
  const count = new Set(inputs.map(({ sha256 }) => sha256)).size;
  return files.size === count && inputs.every(({ sha256, bytes }) => files.get(sha256)?.byteLength === bytes);
}

/**
 * Prepare the step input and its attachments together. The trusted caller has already accepted the
 * SDK receipt for this edit. Only history commits it; history rechecks each source file's digest.
 */
export function evaluationInput(original: string, checked: CheckedRecipe, files: SourceFiles) {
  const { recipeSha256, recipe } = checked;
  if (original.length > maxRecipeBytes || recipe.inputs.length > maxOperands) return refuse({ code: "too-large" });
  const bytes = new TextEncoder().encode(original);
  if (bytes.byteLength > maxRecipeBytes) return refuse({ code: "too-large" });
  if (!bytes.byteLength || digestOf(bytes) !== recipeSha256) return invalid("input.recipe");
  if (!matchesFiles(recipe.inputs, files)) return invalid("input.sources");
  const sources = recipe.inputs.map(({ sha256 }) => sha256);
  const attachments = new Map(files).set(recipeSha256, bytes);
  return accept({ input: { recipe: recipeSha256, sources }, files: attachments });
}
