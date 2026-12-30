import { html, nothing } from "lit";
import type { Step } from "../../design/design";
import type { OpenDesign } from "../../open/open-design";
import { readSketch, type SketchInput } from "../../sketch/sketch";
import { finishFocus, lineSizeFocus, lineStartFocus } from "./line-actions";
import { blankLineFields, canExtend, emptyLine, type LineDraft, lineIn } from "./line-draft";
import { pathField, pathFinish, pathStart } from "./path-actions";
import { convertLine, emptyPath, type PathDraft, resetPath } from "./path-draft";
import { type RoundDraft, startRound } from "./round-draft";
import { roundTool } from "./round-workspace";
import { drawingMode } from "./sketch-controls";
import type { FaceOutline } from "./sketch-face";
import { emptySketch, type Shape } from "./sketch-input";
import { sheetArea } from "./sketch-sheet";
import type { Draft } from "./sketch-workspace";

export type Drawing = Draft | LineDraft | PathDraft;
type Placed = { readonly mode: Drawing; readonly focus: string };

function drawingBase(open: OpenDesign, input: SketchInput, outline?: FaceOutline, step?: Step) {
  const base = open.shown.state;
  const shape = step ? readSketch(input, base.design) : undefined;
  return { base, open, outline, ...(step && { step }), area: outline?.area ?? sheetArea(shape) };
}

function linePlacement(mode: LineDraft): Placed {
  if (!mode.step) return { mode, focus: lineStartFocus };
  return { mode, focus: canExtend(mode) && lineIn(mode) ? lineSizeFocus : finishFocus };
}

export function drawing(open: OpenDesign, input: SketchInput, outline?: FaceOutline, step?: Step): Placed {
  const shared = drawingBase(open, input, outline, step);
  if (input.shape === "path") {
    return {
      mode: { ...shared, phase: "path", input, tool: "arc", fields: {} },
      focus: step ? pathFinish : pathStart,
    };
  }
  if (input.shape === "line") {
    return linePlacement({ ...shared, phase: "line", input, fields: blankLineFields });
  }
  const field = { circle: "diameter", polygon: "sides", rectangle: "width", slot: "spacing" }[input.shape];
  const focus = `#cad-sketch-${field}`;
  return { mode: { ...shared, phase: "draw", input, placed: !!step }, focus };
}

const all: readonly Shape[] = ["rectangle", "circle", "line", "path", "slot", "polygon"];
const pathTools: readonly Shape[] = ["line", "path"];

function canConvertLine({ input, step }: LineDraft) {
  // Only the current format can save an open line chain as a mixed path.
  return !input.close && (!step || step.version >= 5);
}

export function drawingTools(draft: Drawing | undefined): readonly Shape[] {
  if (!draft) return [];
  if (draft.phase === "path") return draft.input.close ? [] : pathTools;
  if (draft.phase === "line" && draft.input.segments.length) {
    return canConvertLine(draft) ? pathTools : [];
  }
  return draft.step ? [] : all;
}

export function sketchToolRow(
  draft: Drawing | undefined,
  switchTool: (shape: Shape) => void,
  cancel: () => void,
  openRound: (mode: RoundDraft) => void,
) {
  const tools = drawingTools(draft);
  const row = drawingMode(activeTool(draft), tools.length ? switchTool : undefined, !!draft?.pending, cancel, tools);
  const round = draft && startRound(draft);
  return html`${row}${round ? roundTool(() => openRound(round)) : nothing}`;
}

const activeTool = (draft: Drawing | undefined) =>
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
  return drawing(draft.open, newSketch(shape, draft.input), draft.outline);
}

function newSketch(shape: Shape, { plane, face }: SketchInput) {
  if (shape === "path") return emptyPath(plane, face);
  return shape === "line" ? emptyLine(plane, face) : emptySketch(shape, plane, face);
}
