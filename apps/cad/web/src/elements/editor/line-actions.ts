import { profileIssue } from "../../engine/profile";
import { type AxisOffer, axisActions, keepOffer } from "./line-constraints";
import {
  blankLineFields,
  cancelLinePreview,
  canExtend,
  type LineDraft,
  type LineField,
  lineIn,
  nextLine,
  nextLineId,
  startAt,
} from "./line-draft";
import { outlineIssues } from "./line-workspace";
import type { Corner } from "./sketch-input";

export const lineStartFocus = ".cad-editor-sketch-sheet";
export const lineSizeFocus = "#cad-line-length";
export const finishFocus = ".cad-editor-sketch-confirm";

export function lineActions(
  current: () => LineDraft | undefined,
  show: (draft: LineDraft, focus?: string) => void,
  finish: () => void,
  leave: () => void,
) {
  function place(point?: Corner, axis?: AxisOffer) {
    const draft = current();
    if (!draft || !canExtend(draft) || !draft.input.x) return;
    const next = nextLine(draft, lineIn(draft), point ?? draft.hover);
    if (!next) {
      show(
        { ...draft, issue: "Pick a different endpoint or enter a positive length and a valid angle." },
        lineSizeFocus,
      );
      return;
    }
    const segment = { ...next.segment, ...axis };
    const input = { ...draft.input, segments: [...draft.input.segments, segment] };
    const placed = {
      ...draft,
      input,
      fields: blankLineFields,
      hover: undefined,
      issue: undefined,
      conflict: undefined,
    };
    if (axis && !lineIn(placed)) return show({ ...draft, issue: "This constraint would collapse the line." });
    show(placed, canExtend(placed) ? lineSizeFocus : finishFocus);
  }

  const axes = axisActions(current, show, place, (draft, point) => nextLine(draft, lineIn(draft), point)?.curve);
  return {
    ...axes,
    finish,
    place,
    cancel() {
      const draft = current();
      if (!draft || draft.pending) return;
      const reset = cancelLinePreview(draft);
      if (reset) show(reset, !reset.input.x ? lineStartFocus : canExtend(reset) ? lineSizeFocus : finishFocus);
      else leave();
    },
    pick(point: Corner, shiftKey = false) {
      const draft = current();
      if (!draft || !canExtend(draft)) return;
      if (!draft.input.x) show({ ...draft, input: startAt(draft.input, point) }, lineSizeFocus);
      else axes.endpoint(point, shiftKey);
    },
    close() {
      const draft = current();
      if (!draft || draft.pending || draft.input.close || draft.input.segments.length < 2) return;
      const input = { ...draft.input, close: nextLineId(draft.input) };
      const closed = lineIn({ ...draft, input });
      const issue = closed ? profileIssue(closed) : "degenerate";
      if (issue) show({ ...draft, issue: outlineIssues[issue] });
      else
        show(
          { ...draft, input, fields: blankLineFields, hover: undefined, issue: undefined, conflict: undefined },
          finishFocus,
        );
    },
    input(field: LineField, value: string) {
      const draft = current();
      if (draft && canExtend(draft))
        show({ ...draft, fields: { ...draft.fields, [field]: value }, issue: undefined, conflict: undefined });
    },
    hover(point: Corner | undefined) {
      const draft = current();
      if (!draft?.input.x || !canExtend(draft)) return;
      if (!point && keepOffer(draft, () => nextLine(draft, lineIn(draft), draft.hover)?.curve)) return;
      show({ ...draft, hover: point });
    },
    cursor(cursor: Corner) {
      const draft = current();
      if (draft && !draft.input.x) show({ ...draft, cursor });
    },
  };
}
