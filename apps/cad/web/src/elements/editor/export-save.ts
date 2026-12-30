import type { SavedRevision } from "@prism3d/shared/library";
import type { BrowserRuntime } from "@prism3d/shared/runtime";
import type { ExportBody } from "../../export/write";
import type { ExportChoices } from "./export-dialog";

/** What Projects publishes to save an exported file in the project of the revision it was made from. */
export interface SaveForm {
  /** Says how the save went. It takes the file, its name and the revision it was made from as properties. */
  readonly element: HTMLElement;
  /** Resolves to where the file is, or to undefined when it was not saved. */
  readonly save: () => Promise<SavedRevision | undefined>;
  /** Another file is on offer, so what was said about the last one goes. */
  readonly reset: () => void;
}

type Placed = HTMLElement & Partial<Pick<SaveForm, "save" | "reset">>;

/** Undefined when Projects could not be loaded. The export can still be downloaded. */
export async function saveForm(runtime: BrowserRuntime): Promise<SaveForm | undefined> {
  try {
    const element: Placed = await runtime.place("projects", "projects-save-export");
    return {
      element,
      save: async () => element.save?.(),
      reset: () => element.reset?.(),
    };
  } catch {
    return undefined;
  }
}

const details = { coarse: "Coarse", standard: "Standard", fine: "Fine" };
const units = { mm: "millimeters", in: "inches" };

/** How the file was made, for Projects to show with the revision it came from. Undefined when there was no choice. */
export function madeWith({ format, unit, detail, bodies }: ExportChoices, all: readonly ExportBody[]) {
  const chosen = all.filter(({ id }) => bodies.has(id));
  const parts = [
    ...(format === "step" ? [] : [`${details[detail]} detail, ${units[unit]}`]),
    ...(chosen.length < all.length ? [`Bodies: ${chosen.map(({ name }) => name).join(", ")}`] : []),
  ];
  return parts.length ? parts.join(". ") : undefined;
}
