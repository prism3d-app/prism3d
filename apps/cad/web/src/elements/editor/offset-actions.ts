import type { Flat } from "../../engine/engine";
import {
  type OffsetDraft,
  offsetOf,
  offsetStart,
  offsetThrough,
  offsetTool,
  type Result,
  sidesOf,
} from "./offset-draft";
import { areaWith } from "./projection-pick";
import { addBeside, replaced, stale } from "./sketch-beside";
import { type Drawing, validDraft } from "./sketch-mode";

/**
 * Offsetting changes nothing until it is applied: it adds a sketch beside this one, or replaces the outline in the
 * open draft.
 */
export function offsetActions(
  current: () => OffsetDraft | undefined,
  show: (mode: OffsetDraft | Drawing | undefined, focus?: string) => void,
) {
  const change = (next: (mode: OffsetDraft) => OffsetDraft) => {
    const mode = current();
    if (mode && !mode.pending) show(next(mode));
  };
  return {
    distance: (distance: string) => change((mode) => ({ ...mode, distance, issue: undefined })),
    side: (at: number) => change((mode) => ({ ...mode, side: sidesOf(mode)[at] ?? mode.side })),
    result: (result: Result) => change((mode) => ({ ...mode, result })),
    click: (point: Flat) => change((mode) => offsetThrough(mode, point)),
    async apply(event: SubmitEvent) {
      event.preventDefault();
      const mode = current();
      if (!mode || mode.pending) return;
      const outcome = offsetOf(mode);
      if (!outcome.ok) return;
      if (!validDraft(mode.draft, mode.draft.open)) return show({ ...mode, issue: stale });
      if (mode.result === "new") return addBeside(mode, outcome.input, "offset", current, show);
      show(replaced(mode, outcome.input, areaWith(mode.draft.area, outcome.curves)), offsetTool);
    },
    cancel() {
      const mode = current();
      if (mode && !mode.pending) show(mode.draft, offsetTool);
    },
  };
}

export { offsetStart };
export type OffsetActions = ReturnType<typeof offsetActions>;
