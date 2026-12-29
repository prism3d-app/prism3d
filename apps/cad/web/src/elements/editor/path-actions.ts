import { profileIssue } from "../../engine/profile";
import { outlineIssues } from "./line-workspace";
import {
  atAnchor,
  canClosePath,
  canPlace,
  nextId,
  type PathDraft,
  type PathField,
  resetPath,
  resolved,
} from "./path-draft";
import { pathPlacement, radialFields } from "./path-placement";
import { type Corner, withUnit } from "./sketch-input";

export const pathStart = ".cad-editor-sketch-sheet";
export const pathFinish = ".cad-editor-sketch-confirm";
export const pathField = ({ tool }: PathDraft) => (tool === "arc" ? "#cad-path-radius" : "#cad-path-length");

const hasPendingPlacement = (draft: PathDraft) =>
  draft.edit || draft.radial || draft.hover || draft.issue || Object.keys(draft.fields).length;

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
  const place = (point?: Corner) => {
    const draft = current();
    if (!draft || !canPlace(draft)) return;
    if (!draft.input.x) return placeCenter(draft, show);
    const made = pathPlacement(draft, point ?? draft.hover);
    if (!made) {
      const issue =
        draft.tool === "arc"
          ? "Enter a positive radius and a nonzero sweep smaller than 360°, or pick another point."
          : "Enter a positive length and an angle, or pick a different endpoint.";
      show({ ...draft, issue }, pathField(draft));
      return;
    }
    const issue = made.input.close && profileIssue(made.shape);
    if (issue) show({ ...draft, issue: outlineIssues[issue] });
    else show(resetPath(draft, made.input), pathFinish);
  };

  return {
    finish,
    place,
    pick(point: Corner) {
      const draft = current();
      if (!draft || !canPlace(draft) || draft.edit) return;
      if (!draft.input.x) show(resetPath(draft, atAnchor(draft.input, point)), pathField(draft));
      else if (draft.tool === "arc" && !draft.radial) {
        const fields = radialFields(draft, point);
        if (fields) show({ ...draft, fields, radial: true, hover: undefined, issue: undefined }, "#cad-path-sweep");
      } else place(point);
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
      const arc = draft.input.segments.find((item) => item.id === id);
      if (arc?.kind === "arc") {
        const { radius, start, sweep } = arc;
        const center = draft.input.segments[0] === arc ? { x: draft.input.x, y: draft.input.y } : {};
        show(
          { ...resetPath(draft), tool: "arc", edit: id, fields: { ...center, radius, start, sweep } },
          "#cad-path-radius",
        );
      }
    },
    field(field: PathField, value: string) {
      const draft = current();
      if (draft && canPlace(draft)) show({ ...draft, fields: { ...draft.fields, [field]: value }, issue: undefined });
    },
    hover(point: Corner | undefined) {
      const draft = current();
      if (draft?.input.x && canPlace(draft) && !draft.edit) show({ ...draft, hover: point });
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
