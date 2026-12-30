import type { Flat } from "../../engine/engine";
import {
  type OffsetDraft,
  offsetOf,
  offsetStart,
  offsetThrough,
  offsetTool,
  type Result,
  saved,
  sidesOf,
} from "./offset-draft";
import { areaWith } from "./projection-pick";
import { sketchCommand } from "./sketch-input";
import { type Drawing, drawing, validDraft } from "./sketch-mode";

const stale = "The design changed or became read only. Cancel and reopen the sketch.";
const unsaved = "CAD couldn’t save this sketch, so the offset wasn’t added. Your changes are still here.";
const unadded = "CAD couldn’t add the offset as a new sketch.";

/** The open sketch with the offset in place of its outline. Nothing is saved until the sketch is finished. */
function replaced({ draft }: OffsetDraft, input: Drawing["input"], area: Drawing["area"]): Drawing {
  if (input.shape === draft.input.shape) return { ...draft, input, area, issue: undefined } as Drawing;
  const { mode } = drawing(draft.open, input, draft.outline, draft.step);
  return { ...mode, area };
}

/**
 * Offsetting changes nothing until it is applied. A new sketch is added by the same commands as any other sketch:
 * one that saves this sketch when it has changes, and one that adds the offset.
 */
export function offsetActions(
  current: () => OffsetDraft | undefined,
  show: (mode: OffsetDraft | Drawing | undefined, focus?: string) => void,
) {
  const change = (next: (mode: OffsetDraft) => OffsetDraft) => {
    const mode = current();
    if (mode && !mode.pending) show(next(mode));
  };
  async function add(mode: OffsetDraft, input: Drawing["input"]) {
    const { draft } = mode;
    const pending = { ...mode, pending: true, issue: undefined };
    const settle = (issue: string | undefined) => {
      if (current() !== pending) return;
      if (issue) show({ ...mode, issue });
      else show(undefined, ".cad-sketch-start");
    };
    show(pending);
    if (!saved(mode)) {
      const kept = await draft.open.run(sketchCommand(mode.source, draft.base.design, draft.step));
      if (!kept?.ok) return settle(unsaved);
    }
    const added = await draft.open.run(sketchCommand(input, draft.open.shown.state.design));
    settle(added?.ok ? undefined : unadded);
  }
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
      if (mode.result === "new") return add(mode, outcome.input);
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
