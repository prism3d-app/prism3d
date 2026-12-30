import type { BrowserRuntime } from "@prism3d/shared/runtime";
import type { StepTypes } from "../../design/step-types";
import type { ExportBody } from "../../export/write";
import { OpenDesign } from "../../open/open-design";
import { nameOf, readSaved, type SavedDesign } from "../../open/saved-design";
import { STEP_TYPES } from "../../step-types";
import { namedBodies } from "./bodies";

/** The built design a file is written from. */
export interface ExportSource {
  readonly design: OpenDesign;
  /** The view of that design the bodies are in. */
  readonly seen: number;
  readonly bodies: readonly ExportBody[];
  /** A step that is on made triangles, so there are no exact solids for STEP. */
  readonly isMesh: boolean;
  /** Set when it is the revision in Library and not what the editor shows. */
  readonly revision?: SavedDesign;
  /** Lets go of a design that was opened only for this. */
  readonly close: () => void;
}

/** A design with changes since its revision exports that revision, so the file is what Library says it came from. */
export const exportsSaved = (design: OpenDesign) => design.saved !== undefined && !design.isSaved;

/** Whether there is something to write a file from. A design that can only be viewed has no solids. */
export function canExport(design: OpenDesign) {
  const { unavailable, isBuilding, view } = design.shown;
  if (unavailable) return false;
  return exportsSaved(design) || (!isBuilding && Boolean(view?.bodies.length));
}

function shownOf(design: OpenDesign, types: StepTypes, close: () => void = () => undefined): ExportSource | undefined {
  const { view, state } = design.shown;
  if (!view?.bodies.length) return undefined;
  const isMesh = state.design.steps.some((step) => step.enabled && types.find(step)?.mesh === true);
  return { design, seen: view.number, bodies: namedBodies(design.shown), isMesh, close };
}

/** What the editor shows. `types` are the steps this page can run. */
export const shownSource = (design: OpenDesign, types: StepTypes = STEP_TYPES) => shownOf(design, types);

/** Settles once nothing is building, with whether every step worked. */
function built(design: OpenDesign) {
  return new Promise<boolean>((resolve) => {
    const look = () => {
      const { isBuilding, failures, stopped, unavailable } = design.shown;
      if (isBuilding) return;
      unsubscribe();
      resolve(!failures.size && !stopped && !unavailable);
    };
    const unsubscribe = design.subscribe(look);
    look();
  });
}

/**
 * The revision as Library has it, built again beside the open design. Undefined when Library does not give it or it
 * cannot be built. `open` starts a design that keeps nothing in this browser.
 */
export async function savedSource(
  runtime: BrowserRuntime,
  revision: SavedDesign,
  open = (name: string, file: Blob) => new OpenDesign(name, file),
  types: StepTypes = STEP_TYPES,
): Promise<ExportSource | undefined> {
  const file = await readSaved(runtime, revision);
  if (!(file instanceof Blob)) return undefined;
  const design = open(nameOf(revision.fileName), file);
  const source = !(await design.opened) && (await built(design)) && shownOf(design, types, () => design.close());
  if (!source) design.close();
  return source ? { ...source, revision } : undefined;
}
