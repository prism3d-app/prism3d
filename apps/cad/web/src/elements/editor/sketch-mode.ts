import { html, nothing } from "lit";
import type { Step } from "../../design/design";
import type { OpenDesign } from "../../open/open-design";
import { readSketch, type SketchInput } from "../../sketch/sketch";
import { constructionStart } from "./construction-actions";
import { startConstruction } from "./construction-draft";
import { constructionTool } from "./construction-workspace";
import { dimensionTargets } from "./dimension-draft";
import { dimensionTool } from "./dimension-workspace";
import { finishFocus, lineSizeFocus, lineStartFocus } from "./line-actions";
import { blankLineFields, canExtend, emptyLine, type LineDraft, lineIn } from "./line-draft";
import { linkTool } from "./link-workspace";
import { canMirror, mirrorStart, startMirror } from "./mirror-draft";
import { mirrorTool } from "./mirror-workspace";
import { moveTool } from "./move-workspace";
import { canOffset, offsetStart, startOffset } from "./offset-draft";
import { offsetTool } from "./offset-workspace";
import { pathField, pathFinish, pathStart } from "./path-actions";
import { convertLine, emptyPath, type PathDraft, type PathTool, resetPath } from "./path-draft";
import { type PlaneDraft, planeFocus, replacePlane } from "./plane-draft";
import { planeTool } from "./plane-workspace";
import { projectionStart } from "./projection-actions";
import { canProject, startProjection } from "./projection-draft";
import { projectionTool } from "./projection-workspace";
import { relationTool } from "./relation-workspace";
import { type RoundDraft, startRound } from "./round-draft";
import { roundTool } from "./round-workspace";
import { drawingMode } from "./sketch-controls";
import type { FaceOutline } from "./sketch-face";
import type { GuideDraft } from "./sketch-guide-modes";
import { emptySketch, type Tool } from "./sketch-input";
import { sheetArea } from "./sketch-sheet";
import type { Draft, SketchDraft } from "./sketch-workspace";
import type { SketchInsertion } from "./step-history";
import { trimStart } from "./trim-actions";
import { canTrim, startTrim } from "./trim-draft";
import { trimTool } from "./trim-workspace";

export type Drawing = Draft | LineDraft | PathDraft;

export function available(design: OpenDesign | undefined): design is OpenDesign {
  return !!design && !design.editing?.readOnly && !design.shown.unavailable && !design.shown.stopped;
}

export function validDraft(
  { open, base, insertion }: Pick<SketchDraft, "open" | "base" | "insertion">,
  current: OpenDesign | undefined,
) {
  return open === current && available(open) && open.shown.state.number === (insertion?.seen ?? base.number);
}

/** Modes that change one part of the open sketch and then go back to it. */
export const subModes: Readonly<Record<string, string>> = {
  dimension: "Dimension",
  links: "Other constraints",
  move: "Move sketch",
  relations: "Constraints",
  round: "Round corner",
  construction: "Construction line",
  projection: "Project edges",
  trim: "Trim or extend",
  offset: "Offset",
  mirror: "Mirror",
};
type Placed = { readonly mode: Drawing; readonly focus: string };

export interface DrawingOptions {
  readonly outline?: FaceOutline | undefined;
  readonly step?: Step | undefined;
  readonly tool?: PathTool | undefined;
  readonly insertion?: SketchInsertion | undefined;
}

function drawingBase(open: OpenDesign, input: SketchInput, { outline, step, insertion }: DrawingOptions) {
  const base = open.shown.state;
  const shape = step ? readSketch(input, base.design) : undefined;
  return { base, open, outline, insertion, ...(step && { step }), area: outline?.area ?? sheetArea(shape) };
}

function linePlacement(mode: LineDraft): Placed {
  if (!mode.step) return { mode, focus: lineStartFocus };
  return { mode, focus: canExtend(mode) && lineIn(mode) ? lineSizeFocus : finishFocus };
}

export function drawing(open: OpenDesign, input: SketchInput, options: DrawingOptions = {}): Placed {
  const { step, tool } = options;
  const shared = drawingBase(open, input, options);
  if (input.shape === "path") {
    // A reopened path carries on with the kind of segment it ends in.
    return {
      mode: { ...shared, phase: "path", input, tool: tool ?? input.segments.at(-1)?.kind ?? "arc", fields: {} },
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

const all: readonly Tool[] = ["rectangle", "circle", "line", "path", "curve", "slot", "polygon"];
const pathTools: readonly Tool[] = ["line", "path", "curve"];
/** The tools that add a segment to a path, and the kind of segment each one adds. */
const segmentTools = { line: "line", path: "arc", curve: "bezier" } as const;
const toolNames = { line: "line", arc: "path", bezier: "curve" } as const;
const addsSegment = (tool: Tool): tool is keyof typeof segmentTools => Object.hasOwn(segmentTools, tool);

function canConvertLine({ input, step }: LineDraft) {
  // Only the current format can save an open line chain as a mixed path.
  return !input.close && (!step || step.version >= 5);
}

export function drawingTools(draft: Drawing | undefined): readonly Tool[] {
  if (!draft) return [];
  if (draft.input.links?.length) return [];
  return availableTools(draft);
}

function availableTools(draft: Drawing): readonly Tool[] {
  if (draft.phase === "path") return draft.input.close ? [] : pathTools;
  if (draft.phase === "line" && draft.input.segments.length) {
    return canConvertLine(draft) ? pathTools : [];
  }
  return draft.step ? [] : all;
}

type OpenMode = (mode: RoundDraft | PlaneDraft | GuideDraft, focus: string) => void;

/** The modes that change one part of the open sketch. */
function modeTools(draft: Drawing, open: OpenMode) {
  const targets = dimensionTargets(draft);
  const round = startRound(draft);
  const plane = replacePlane(draft);
  const construction = startConstruction(draft);
  // The model's edges are only read when the mode is opened.
  const project = () => {
    const projection = startProjection(draft);
    if (projection) open(projection, projectionStart);
  };
  const trim = () => {
    const stops = startTrim(draft);
    if (stops) open(stops, trimStart);
  };
  const mirror = () => {
    const mode = startMirror(draft);
    if (mode) open(mode, mirrorStart);
  };
  const offset = () => {
    const mode = startOffset(draft);
    if (mode) open(mode, offsetStart);
  };
  return html`${moveTool(draft, open)}${dimensionTool(draft, targets, open)}${relationTool(draft, targets, open)}
  ${linkTool(draft, targets.length > 0, open)}
  ${canTrim(draft) ? trimTool(trim) : nothing}${canOffset(draft) ? offsetTool(offset) : nothing}${canMirror(draft) ? mirrorTool(mirror) : nothing}${round ? roundTool(() => open(round, ".cad-round-choice")) : nothing}${
    construction ? constructionTool(() => open(construction, constructionStart)) : nothing
  }${canProject(draft) ? projectionTool(project) : nothing}${plane ? planeTool(() => open(plane, planeFocus)) : nothing}`;
}

export function sketchToolRow(
  draft: Drawing | undefined,
  switchTool: (shape: Tool) => void,
  cancel: () => void,
  open: OpenMode,
) {
  const tools = drawingTools(draft);
  const row = drawingMode(activeTool(draft), tools.length ? switchTool : undefined, !!draft?.pending, cancel, tools);
  return html`${row}${draft ? modeTools(draft, open) : nothing}`;
}

const activeTool = (draft: Drawing | undefined): Tool | undefined =>
  draft?.phase === "path" ? toolNames[draft.tool] : draft?.input.shape;

function retargetPath(draft: PathDraft, tool: PathTool): Placed {
  const mode = { ...resetPath(draft), tool } as const;
  return { mode, focus: draft.input.x ? pathField(mode) : pathStart };
}

/** A chain already being drawn carries on with the new kind of segment. */
function continued(draft: Drawing, tool: PathTool): Placed | undefined {
  if (draft.phase === "path") return retargetPath(draft, tool);
  if (draft.phase !== "line" || tool === "line" || !draft.input.segments.length) return undefined;
  const mode = { ...draft, phase: "path", input: convertLine(draft.input), tool, fields: {} } as const;
  return { mode, focus: pathField(mode) };
}

const allowed = (draft: Drawing, shape: Tool) =>
  !draft.pending && activeTool(draft) !== shape && drawingTools(draft).includes(shape);

export function changeTool(draft: Drawing, shape: Tool): Placed | undefined {
  if (!allowed(draft, shape)) return undefined;
  const tool = addsSegment(shape) ? segmentTools[shape] : undefined;
  const chain = tool && continued(draft, tool);
  return (
    chain ??
    drawing(draft.open, newSketch(shape, draft.input), { outline: draft.outline, insertion: draft.insertion, tool })
  );
}

function newSketch(shape: Tool, kept: SketchInput) {
  const { plane, face } = kept;
  if (shape === "path" || shape === "curve") return emptyPath(plane, face, kept);
  return shape === "line" ? emptyLine(plane, face, kept) : emptySketch(shape, plane, face, kept);
}
