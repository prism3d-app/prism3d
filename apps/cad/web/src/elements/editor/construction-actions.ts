import {
  type ConstructionDraft,
  type ConstructionField,
  dropEntry,
  editLine,
  pickPoint,
  placeLine,
  removeLine,
  withConstruction,
} from "./construction-draft";
import type { Corner } from "./sketch-input";
import type { Drawing } from "./sketch-mode";

export const constructionStart = "#cad-construction-startX";
const toolFocus = ".cad-sketch-construction";

/** Construction lines change only the unfinished sketch. Finish sketch saves them with everything else. */
export function constructionActions(
  current: () => ConstructionDraft | undefined,
  show: (mode: ConstructionDraft | Drawing, focus?: string) => void,
) {
  const change = (next: (mode: ConstructionDraft) => ConstructionDraft, focus?: string) => {
    const mode = current();
    if (mode) show(next(mode), focus);
  };
  const done = () => {
    const mode = current();
    if (mode) show(withConstruction(mode), toolFocus);
  };
  return {
    input: (field: ConstructionField, value: string) =>
      change((mode) => ({ ...mode, fields: { ...mode.fields, [field]: value }, issue: undefined })),
    click: (point: Corner) => change((mode) => pickPoint(mode, point)),
    move: (hover: Corner | undefined) => change((mode) => ({ ...mode, hover })),
    edit: (id: string) => change((mode) => editLine(mode, id), constructionStart),
    remove: () => change(removeLine, constructionStart),
    place(event: SubmitEvent) {
      event.preventDefault();
      change(placeLine, constructionStart);
    },
    done,
    cancel() {
      const mode = current();
      const cleared = mode && dropEntry(mode);
      if (cleared) show(cleared, constructionStart);
      else done();
    },
  };
}

export type ConstructionActions = ReturnType<typeof constructionActions>;
