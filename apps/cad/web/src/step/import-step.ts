import { digestOf } from "@prism3d/shared/cad/result";
import { isLabel } from "@prism3d/shared/cad/shape";
import { buildStep } from "../build/build-step";
import { type Design, EMPTY_DESIGN, randomId, type Step } from "../design/design";
import type { StepInspection } from "./inspection";

const type = "import";
const version = 1;

export const importStep = buildStep({
  type,
  version,
  fields: { file: { kind: "attachment" } },
  fixedFirst: true,
  run({ file }, site) {
    // The digest cannot change for this step. Keep the traversal order of the pinned reader for v1; never key
    // on kernel handles, part names (which can repeat), or bounds (which can coincide).
    return { bodies: new Map(site.importStep(file).map((body, at) => [`${site.step}/${at + 1}`, body])) };
  },
});

/** The first step owns the exact exchange bytes, not a drawing or a path to the source. */
export function stepDesign(source: Uint8Array<ArrayBuffer>, name: string, { names }: StepInspection) {
  const digest = digestOf(source);
  const step: Step = {
    id: randomId("s"),
    type,
    version,
    name: isLabel(name) ? name : "Imported STEP",
    enabled: true,
    madeBy: "person",
    input: { file: digest },
  };
  const bodies = names.flatMap((name, at) => (isLabel(name) ? [{ id: `${step.id}/${at + 1}`, name }] : []));
  const design: Design = { ...EMPTY_DESIGN, steps: [step], bodies };
  return { design, files: new Map([[digest, source]]) };
}
