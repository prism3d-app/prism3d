import { readStepExchange } from "@prism3d/shared/cad/kernel";
import { digestOf } from "@prism3d/shared/cad/result";
import { buildStep } from "../build/build-step";
import { EMPTY_DESIGN, randomId, type Step } from "../design/design";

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

/** Seed a new design with the original exchange bytes. Replay, not the saved preview, validates and owns the solids. */
export async function stepDesign(file: Blob) {
  const read = await readStepExchange(file, {}, ({ source }) => {
    const digest = digestOf(source);
    const step: Step = {
      id: randomId("s"),
      type,
      version,
      name: "Imported STEP",
      enabled: true,
      madeBy: "person",
      input: { file: digest },
    };
    return { status: "ready" as const, design: { ...EMPTY_DESIGN, steps: [step] }, files: new Map([[digest, source]]) };
  });
  return read.status === "ready" ? read : ({ status: read.status === "capacity" ? "too-large" : "damaged" } as const);
}
