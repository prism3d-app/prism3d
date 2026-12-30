import { profileIssue } from "../../engine/profile";
import { type AxisOffer, axisActions, keepOffer } from "./line-constraints";
import { outlineIssues } from "./line-workspace";
import {
  atAnchor,
  canClosePath,
  canPlace,
  hasPendingPlacement,
  nextId,
  type PathDraft,
  type PathField,
  prepared,
  resetPath,
  resolved,
} from "./path-draft";
import { pathPlacement, stagedPick } from "./path-placement";
import { type Corner, withUnit } from "./sketch-input";

export const pathStart = ".cad-editor-sketch-sheet";
export const pathFinish = ".cad-editor-sketch-confirm";
const firstField = { arc: "radius", line: "length", bezier: "startHandleX" } as const;
export const pathField = ({ tool }: PathDraft) => `#cad-path-${firstField[tool]}`;

const placementIssues = {
  arc: "Enter a positive radius and a nonzero sweep smaller than 360°, or pick another point.",
  line: "Enter a positive length and an angle, or pick a different endpoint.",
  bezier: "Enter or pick both handles and an end that is away from the start.",
} as const;

type ShowPath = (draft: PathDraft, focus?: string) => void;

function placeCenter(draft: PathDraft, show: ShowPath) {
  const { fields, input, base } = draft;
  const units = base.design.units;
  const placed = { ...input, x: withUnit(fields.x || "0", units), y: withUnit(fields.y || "0", units) };
  if (resolved(draft, placed)) show(resetPath(draft, placed), pathField(draft));
  else show({ ...draft, issue: "Enter valid coordinates for the first point." }, "#cad-path-x");
}

export function pathActions(
  current: () => PathDraft | undefined,
  show: ShowPath,
  finish: () => void,
  leave: () => void,
) {
  const place = (point?: Corner, axis?: AxisOffer) => {
    const draft = current();
    if (!draft || !canPlace(draft)) return;
    if (!draft.input.x) return placeCenter(draft, show);
    const made = axis ? constrainedPath(draft, axis, point) : pathPlacement(draft, point ?? draft.hover);
    if (!made) {
      show({ ...draft, issue: placementIssues[draft.tool] }, pathField(draft));
      return;
    }
    const issue = made.input.close && profileIssue(made.shape);
    if (issue) show({ ...draft, issue: outlineIssues[issue] });
    else show(resetPath(draft, made.input), pathFinish);
  };

  const axes = axisActions(current, show, place, (draft, point) => pathPlacement(draft, point)?.curve);
  return {
    ...axes,
    finish,
    place,
    pick(point: Corner, shiftKey = false) {
      const draft = current();
      if (!draft || !canPlace(draft) || draft.edit) return;
      if (!draft.input.x) show(resetPath(draft, atAnchor(draft.input, point)), pathField(draft));
      else {
        const staged = stagedPick(draft, point);
        if (staged === undefined) axes.endpoint(point, shiftKey);
        else if (staged) show({ ...draft, ...staged.change, hover: undefined, issue: undefined }, staged.focus);
      }
    },
    close() {
      const draft = current();
      if (!draft || !canClosePath(draft)) return;
      const input = { ...draft.input, close: nextId(draft.input) };
      const contour = resolved(draft, input);
      const issue = contour ? profileIssue(contour) : "degenerate";
      if (issue) show({ ...draft, issue: outlineIssues[issue] });
      else show(resetPath(draft, input), pathFinish);
    },
    edit(id: string) {
      const draft = current();
      if (!draft || draft.pending) return;
      const segment = draft.input.segments.find((item) => item.id === id);
      if (!segment || segment.kind === "line") return;
      const { kind: tool, id: _, ...values } = segment;
      // The first segment also owns where the path starts.
      const anchor = draft.input.segments[0] === segment ? { x: draft.input.x, y: draft.input.y } : {};
      const mode = { ...resetPath(draft), tool, edit: id, fields: { ...anchor, ...values } };
      show(mode, pathField(mode));
    },
    field(field: PathField, value: string) {
      const draft = current();
      if (draft && canPlace(draft))
        show({ ...draft, fields: { ...draft.fields, [field]: value }, issue: undefined, conflict: undefined });
    },
    hover(point: Corner | undefined) {
      const draft = current();
      if (!draft?.input.x || !canPlace(draft) || draft.edit) return;
      if (!point && draft.tool === "line" && keepOffer(draft, () => pathPlacement(draft, draft.hover)?.curve)) return;
      show({ ...draft, hover: point });
    },
    cursor(cursor: Corner) {
      const draft = current();
      if (draft && !draft.input.x) show({ ...draft, cursor });
    },
    cancel() {
      const draft = current();
      if (!draft || draft.pending) return;
      if (hasPendingPlacement(draft)) show(resetPath(draft), canPlace(draft) ? pathField(draft) : pathFinish);
      else if (!draft.input.segments.length && draft.input.x)
        show(resetPath(draft, { ...draft.input, x: "", y: "" }), pathStart);
      else leave();
    },
  };
}

function constrainedPath(draft: PathDraft, axis: AxisOffer, point?: Corner) {
  const segment = pathPlacement(draft, point ?? draft.hover)?.input.segments.at(-1);
  return segment?.kind === "line" ? prepared(draft, { ...segment, ...axis }) : undefined;
}
