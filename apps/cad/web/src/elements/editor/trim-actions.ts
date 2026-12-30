import type { Flat } from "../../engine/engine";
import type { Drawing } from "./sketch-mode";
import { applyStop, chooseAt, type TrimDraft } from "./trim-draft";

/** The list of stops when there is one to choose from, or else the way back to the sketch. */
export const trimStart = "#cad-trim-stop, .cad-trim-done";
const toolFocus = ".cad-sketch-trim";
/** How near a click has to be to a stop on the sheet, in pixels. */
const REACH = 10;

/** Trimming and extending change only the unfinished sketch. Finish sketch saves the chain as it is then. */
export function trimActions(
  current: () => TrimDraft | undefined,
  show: (mode: TrimDraft | Drawing, focus?: string) => void,
) {
  const change = (next: (mode: TrimDraft) => TrimDraft, focus?: string) => {
    const mode = current();
    if (mode) show(next(mode), focus);
  };
  return {
    choose: (chosen: number) => change((mode) => ({ ...mode, chosen })),
    click: (point: Flat, pixelsPerMm: number) => change((mode) => chooseAt(mode, point, REACH / pixelsPerMm)),
    apply(event: SubmitEvent) {
      event.preventDefault();
      change(applyStop, trimStart);
    },
    done() {
      const mode = current();
      if (mode) show(mode.draft, toolFocus);
    },
  };
}

export type TrimActions = ReturnType<typeof trimActions>;
