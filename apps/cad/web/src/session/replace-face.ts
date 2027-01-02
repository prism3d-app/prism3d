import type { FaceRepairSite } from "../build/face-repair";
import type { Design } from "../design/design";
import { faceLeaf, replaceFaceInput } from "../design/fields";
import { invalid } from "../design/refusal";
import type { StepTypes } from "../design/step-types";

export function faceReplacement(types: StepTypes, design: Design, repair: FaceRepairSite, picked: unknown) {
  const step = design.steps.find(({ id }) => id === repair.target.step);
  const leaf = step && faceLeaf(types.leaves(step), repair.target.field);
  if (!step || !leaf) return undefined;
  const face = repair.referenceFor(picked);
  if (!face) return invalid("part");
  const input = replaceFaceInput(step.input, leaf, face);
  return { ok: true, value: { type: "step.change", step: step.id, input } } as const;
}
