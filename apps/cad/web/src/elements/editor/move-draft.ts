import type { Design } from "../../design/design";
import { evaluate } from "../../design/formula/evaluate";
import { parameterValues } from "../../design/formula/parameters";
import type { Curve } from "../../engine/engine";
import { SAME } from "../../engine/outline";
import { readSketch, type SketchInput, type SketchShape } from "../../sketch/sketch";
import { canMove, type Movement, moveLabels, movement } from "./move-definition";
import { moveConflict, moveReferences } from "./move-dependents";
import { moveGeometry } from "./move-geometry";
import { finished, outlineOf } from "./offset-draft";
import { lengthText } from "./path-draft";
import { areaWith } from "./projection-pick";
import { type Corner, withUnit } from "./sketch-input";
import type { Drawing } from "./sketch-mode";
import type { Sheet } from "./sketch-sheet";

type Fields = { readonly across: string; readonly up: string };
type Change = NonNullable<ReturnType<typeof moveGeometry>>;

export interface MoveDraft {
  readonly phase: "move";
  readonly draft: Drawing;
  readonly source: SketchInput;
  readonly original: SketchShape | undefined;
  readonly state: Movement;
  readonly fields: Fields;
  readonly references: readonly Curve[];
  readonly area: Sheet["area"];
  readonly beforeDrag?: MoveDraft | undefined;
  readonly change?: Change | undefined;
  readonly issue?: string | undefined;
  readonly conflict?: string | undefined;
}

const zero = { across: "0", up: "0" };
export const moveFocus = ".cad-move-field:not(:disabled), .cad-move-cancel";
const tool = ".cad-move-tool";

export function readyToMove(draft: Drawing) {
  if (draft.pending) return false;
  if (draft.phase === "draw") return !!draft.placed && !draft.first && !draft.moving;
  return placedChain(draft);
}

function placedChain(draft: Exclude<Drawing, { phase: "draw" }>) {
  if (draft.phase === "path" && (draft.edit || draft.radial)) return false;
  return !!draft.input.segments.length && !Object.values(draft.fields).some((value) => value.trim());
}

function outlineState(draft: Drawing) {
  const source = finished(draft);
  const { design } = draft.base;
  const original = readSketch(source, design);
  const state = original ? movement(source, design) : "conflict";
  return { source, original, state } as const;
}

export function startMove(draft: Drawing): MoveDraft {
  const outline = outlineState(draft);
  const references = outline.original ? moveReferences(draft.base.design, outline.source) : [];
  const area = areaWith(draft.area, references);
  return { phase: "move", draft, ...outline, references, fields: zero, area };
}

// Hover changes the pending segment, not the already placed outline.
const statuses = new WeakMap<SketchInput, { design: Design; label: string }>();

export function movementStatus(draft: Drawing | undefined) {
  if (!draft || draft.input.shape === "rectangle" || !readyToMove(draft)) return undefined;
  const { design } = draft.base;
  const cached = statuses.get(draft.input);
  if (cached?.design === design) return cached.label;
  const label = moveLabels[outlineState(draft).state];
  statuses.set(draft.input, { design, label });
  return label;
}

function offsets({ across, up }: Fields, design: Design): Corner | undefined {
  const params = parameterValues(design.parameters);
  if (!params.ok) return undefined;
  const length = (value: string) => evaluate(withUnit(value, design.units), "length", params.values);
  const x = length(across);
  const y = length(up);
  return x.ok && y.ok ? [x.value, y.value] : undefined;
}

function displacement(original: SketchShape, next: SketchShape): Corner {
  return [next.x - original.x, next.y - original.y];
}

const blocked = "That move conflicts with the sketch. Check its dimensions and constraints or try a smaller move.";
function shift(mode: MoveDraft, delta: Corner, fromPointer: boolean) {
  if (!mode.original) return undefined;
  const change = moveGeometry(mode.source, mode.draft.base.design, delta);
  if (!change) return undefined;
  const [x, y] = displacement(mode.original, change.shape);
  // A drag can follow a constraint; a typed offset must be met exactly.
  if (!fromPointer && Math.hypot(x - delta[0], y - delta[1]) > SAME) return undefined;
  return { change, across: lengthText(x), up: lengthText(y) };
}

function preview(mode: MoveDraft, fields: Fields, delta: Corner | undefined, fromPointer: boolean): MoveDraft {
  const next = { ...mode, fields, change: undefined, issue: undefined, conflict: undefined };
  if (!delta) return { ...next, issue: "Enter a length for each offset." };
  if (!delta[0] && !delta[1]) return next;
  const moved = shift(mode, delta, fromPointer);
  if (!moved) return { ...next, issue: blocked };
  const { change, across, up } = moved;
  const conflict = moveConflict(mode.draft.base.design, mode.draft.step, change.input);
  if (conflict)
    return {
      ...next,
      conflict: conflict.id,
      issue: `That move would break a constraint in ${conflict.name}. Try a smaller move.`,
    };
  const area = fromPointer
    ? mode.area
    : areaWith(mode.draft.area, [...mode.references, ...(outlineOf(change.shape) ?? [])]);
  return { ...next, change, area, fields: fromPointer ? { across, up } : fields };
}

function drag(mode: MoveDraft, delta: Corner | undefined, done: boolean) {
  // Keep a single snapshot of what was visible when the drag started, including a prior preview.
  const before = mode.beforeDrag ?? mode;
  if (!delta) return before;
  const next = { ...before, beforeDrag: done ? undefined : before };
  if (!delta[0] && !delta[1]) return next;
  const [x, y] = before.change && before.original ? displacement(before.original, before.change.shape) : [0, 0];
  const total: Corner = [x + delta[0], y + delta[1]];
  return preview(next, { across: lengthText(total[0]), up: lengthText(total[1]) }, total, true);
}

function applied<D extends Drawing>(draft: D, { input, shape }: Change): D {
  const area = areaWith(draft.area, outlineOf(shape) ?? []);
  return { ...draft, input, area, issue: undefined, hover: undefined };
}

export function moveActions(
  current: () => MoveDraft | undefined,
  show: (mode: MoveDraft | Drawing, focus?: string) => void,
) {
  return {
    input(field: keyof Fields, value: string) {
      const mode = current();
      if (!mode || mode.beforeDrag || !canMove(mode.state)) return;
      const fields = { ...mode.fields, [field]: value };
      show(preview(mode, fields, offsets(fields, mode.draft.base.design), false));
    },
    drag(delta: Corner | undefined, done: boolean) {
      const mode = current();
      if (mode && canMove(mode.state)) show(drag(mode, delta, done));
    },
    reset() {
      const mode = current();
      if (mode) show(startMove(mode.draft), moveFocus);
    },
    cancel() {
      const mode = current();
      if (mode) show(mode.draft, tool);
    },
    submit(event: SubmitEvent) {
      event.preventDefault();
      const mode = current();
      if (mode?.change && !mode.beforeDrag) show(applied(mode.draft, mode.change), tool);
    },
  };
}
export type MoveActions = ReturnType<typeof moveActions>;
