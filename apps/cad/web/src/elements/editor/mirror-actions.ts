import type { Flat } from "../../engine/engine";
import { type MirrorDraft, mirrorAt, mirrorOf, mirrorTool, type Result } from "./mirror-draft";
import { areaWith } from "./projection-pick";
import { addBeside, replaced, stale } from "./sketch-beside";
import { type Drawing, validDraft } from "./sketch-mode";

/** How near a click has to be to a line on the sheet, in pixels. */
const REACH = 10;

/**
 * Mirroring changes nothing until it is applied: it adds a sketch beside this one, or carries the open chain on
 * by its image in the open draft.
 */
export function mirrorActions(
  current: () => MirrorDraft | undefined,
  show: (mode: MirrorDraft | Drawing | undefined, focus?: string) => void,
) {
  const change = (next: (mode: MirrorDraft) => MirrorDraft) => {
    const mode = current();
    if (mode && !mode.pending) show(next(mode));
  };
  return {
    choose: (chosen: number) => change((mode) => ({ ...mode, chosen, issue: undefined })),
    result: (result: Result) => change((mode) => ({ ...mode, result, issue: undefined })),
    click: (point: Flat, pixelsPerMm: number) => change((mode) => mirrorAt(mode, point, REACH / pixelsPerMm)),
    async apply(event: SubmitEvent) {
      event.preventDefault();
      const mode = current();
      if (!mode || mode.pending) return;
      const outcome = mirrorOf(mode);
      if (!outcome.ok) return;
      if (!validDraft(mode.draft, mode.draft.open)) return show({ ...mode, issue: stale });
      if (mode.result === "new") return addBeside(mode, outcome.input, "mirror image", current, show);
      show(replaced(mode, outcome.input, areaWith(mode.draft.area, outcome.curves)), mirrorTool);
    },
    cancel() {
      const mode = current();
      if (mode && !mode.pending) show(mode.draft, mirrorTool);
    },
  };
}

export type MirrorActions = ReturnType<typeof mirrorActions>;
