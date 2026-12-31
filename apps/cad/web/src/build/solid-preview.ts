import type { ResultBody } from "@prism3d/shared/cad/result";
import type { Design } from "../design/design";
import { type Leaf, leaves } from "../design/fields";
import { evaluate } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import { readStepInput } from "../design/step-types";
import { type Body, EngineFailure } from "../engine/engine";
import { type ExtrudeInput, previewStep } from "./extrude";
import { StepFailure } from "./failure";
import { type RevolveInput, revolveStep } from "./revolve";
import { NOTHING, type Shapes, type StepSite } from "./site";

export type SolidPreview =
  | { readonly kind: "extrude"; readonly input: ExtrudeInput }
  | { readonly kind: "revolve"; readonly input: RevolveInput; readonly editing?: string | undefined };

/** A reopened feature resolves its references before that step, not in the final edited solid. */
export function revolvePrefix(
  shown: Shapes,
  layers: readonly { readonly id: string; readonly after: Shapes }[],
  design: Design,
  editing: unknown,
) {
  if (editing === undefined) return shown;
  if (typeof editing !== "string") return undefined;
  const step = design.steps.find(({ id }) => id === editing);
  if (!step?.enabled || step.type !== revolveStep.type || step.version !== revolveStep.version) return undefined;
  const at = layers.findIndex(({ id }) => id === editing);
  return at < 0 ? undefined : (layers[at - 1]?.after ?? NOTHING);
}

function revolveInputs(design: Design, input: unknown) {
  const read = readStepInput(revolveStep, input);
  const parameters = parameterValues(design.parameters);
  if (!read.ok || !parameters.ok || typeof read.value["angle"] !== "string") return undefined;
  const angle = evaluate(read.value["angle"], "angle", parameters.values);
  return angle.ok
    ? { fields: { ...read.value, angle: angle.value }, uses: [...leaves(revolveStep.fields, read.value)] }
    : undefined;
}

export function drawRevolve(
  design: Design,
  input: unknown,
  tolerance: number,
  siteOf: (id: string, uses: readonly Leaf[]) => StepSite,
  draw: (body: Body, tolerance: number) => ResultBody["mesh"],
): ResultBody | undefined {
  const checked = revolveInputs(design, input);
  if (!checked) return undefined;
  const id = previewStep(design);
  const site = siteOf(id, checked.uses);
  try {
    const result = revolveStep.run(checked.fields, site);
    const name = `${id}/1`;
    const body = result.bodies?.get(name);
    return body && { id: name, mesh: draw(body, tolerance) };
  } catch (error) {
    if (error instanceof StepFailure || (error instanceof EngineFailure && error.reason === "impossible"))
      return undefined;
    throw error;
  } finally {
    site.abandon();
  }
}
