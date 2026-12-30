import type { Flat } from "../../engine/engine";
import { type ProjectionDraft, projectAt, projectChosen, removeProjection, withProjections } from "./projection-draft";
import type { Drawing } from "./sketch-mode";

/** The list of edges when there is one to choose from, or else the way back to the sketch. */
export const projectionStart = "#cad-projection-edge, .cad-projection-done";
const toolFocus = ".cad-sketch-projection";
/** How near a click has to be to an edge on the sheet, in pixels. */
const REACH = 8;

/** Projections change only the unfinished sketch. Finish sketch saves them with everything else. */
export function projectionActions(
  current: () => ProjectionDraft | undefined,
  show: (mode: ProjectionDraft | Drawing, focus?: string) => void,
) {
  const change = (next: (mode: ProjectionDraft) => ProjectionDraft, focus?: string) => {
    const mode = current();
    if (mode) show(next(mode), focus);
  };
  return {
    choose: (chosen: number) => change((mode) => ({ ...mode, chosen, issue: undefined })),
    click: (point: Flat, pixelsPerMm: number) => change((mode) => projectAt(mode, point, REACH / pixelsPerMm)),
    remove: (id: string) => change((mode) => removeProjection(mode, id), projectionStart),
    project(event: SubmitEvent) {
      event.preventDefault();
      change(projectChosen, projectionStart);
    },
    done() {
      const mode = current();
      if (mode) show(withProjections(mode), toolFocus);
    },
  };
}

export type ProjectionActions = ReturnType<typeof projectionActions>;
