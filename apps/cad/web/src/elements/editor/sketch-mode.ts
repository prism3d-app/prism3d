import type { Step } from "../../design/design";
import type { OpenDesign } from "../../open/open-design";
import { readSketch, type SketchInput } from "../../sketch/sketch";
import { finishFocus, lineSizeFocus, lineStartFocus } from "./line-actions";
import { blankLineFields, canExtend, emptyLine, type LineDraft } from "./line-draft";
import { pathField, pathFinish, pathStart } from "./path-actions";
import { convertLine, emptyPath, type PathDraft, resetPath } from "./path-draft";
import type { FaceOutline } from "./sketch-face";
import { emptySketch, type Shape } from "./sketch-input";
import { sheetArea } from "./sketch-sheet";
import type { Draft } from "./sketch-workspace";

export type Drawing = Draft | LineDraft | PathDraft;
type Placed = { readonly mode: Drawing; readonly focus: string };

export function drawing(open: OpenDesign, input: SketchInput, outline?: FaceOutline, step?: Step): Placed {
  const base = open.shown.state;
  const shape = step ? readSketch(input, base.design) : undefined;
  const shared = { base, open, outline, ...(step && { step }), area: outline?.area ?? sheetArea(shape) };
  if (input.shape === "path") {
    return {
      mode: { ...shared, phase: "path", input, tool: "arc", fields: {} },
      focus: step ? pathFinish : pathStart,
    };
  }
  if (input.shape === "line") {
    const mode: LineDraft = { ...shared, phase: "line", input, fields: blankLineFields };
    return { mode, focus: !step ? lineStartFocus : canExtend(mode) && shape ? lineSizeFocus : finishFocus };
  }
  const focus = input.shape === "circle" ? "#cad-sketch-diameter" : "#cad-sketch-width";
  return { mode: { ...shared, phase: "draw", input, placed: !!step }, focus };
}

const all: readonly Shape[] = ["rectangle", "circle", "line", "path"];
const pathTools: readonly Shape[] = ["line", "path"];

export function drawingTools(draft: Drawing | undefined): readonly Shape[] {
  if (!draft) return [];
  if (draft.phase === "path") return draft.input.close ? [] : pathTools;
  if (draft.phase === "line" && draft.input.segments.length) {
    // Only the current format can save an open line chain as a mixed path.
    return !draft.input.close && (!draft.step || draft.step.version >= 5) ? pathTools : [];
  }
  return draft.step ? [] : all;
}

export const activeTool = (draft: Drawing | undefined) =>
  draft?.phase === "path" && draft.tool === "line" ? "line" : draft?.input.shape;

function retargetPath(draft: PathDraft, shape: Shape): Placed {
  const tool = shape === "line" ? "line" : "arc";
  const mode = { ...resetPath(draft), tool } as const;
  return { mode, focus: draft.input.x ? pathField(mode) : pathStart };
}

export function changeTool(draft: Drawing, shape: Shape): Placed | undefined {
  if (draft.pending || activeTool(draft) === shape || !drawingTools(draft).includes(shape)) return undefined;
  if (draft.phase === "path") return retargetPath(draft, shape);
  if (draft.phase === "line" && shape === "path" && draft.input.segments.length) {
    return {
      mode: { ...draft, phase: "path", input: convertLine(draft.input), tool: "arc", fields: {} },
      focus: "#cad-path-radius",
    };
  }
  const { plane, face } = draft.input;
  const input =
    shape === "path"
      ? emptyPath(plane, face)
      : shape === "line"
        ? emptyLine(plane, face)
        : emptySketch(shape, plane, face);
  return drawing(draft.open, input, draft.outline);
}
