import { html } from "lit";
import type { Step } from "../../design/design";
import type { DesignState } from "../../design/history";
import type { Curve } from "../../engine/engine";
import type { OpenDesign } from "../../open/open-design";
import { readSketch } from "../../sketch/sketch";
import { guidesOf } from "./construction-guides";
import { shownCircle } from "./link-fields";
import { moveConflict } from "./move-dependents";
import { projectedOf } from "./projection-source";
import { dimensionNames } from "./rectangle-dimensions";
import { changeAnchor, editedSize, freedom, movable, opposite, originInView, translated } from "./rectangle-draft";
import { sketchForm } from "./sketch-controls";
import type { FaceOutline } from "./sketch-face";
import { atPoint, byPoints, type Corner, type Field, type SizedInput, unitInput } from "./sketch-input";
import { sheetArea, sketchSheet } from "./sketch-sheet";
import { slotAxis, slotSide } from "./slot-placement";
import type { SketchInsertion } from "./step-history";

export interface SketchDraft {
  readonly base: DesignState;
  readonly open: OpenDesign;
  readonly step?: Step;
  readonly insertion?: SketchInsertion | undefined;
  readonly area: ReturnType<typeof sheetArea>;
  readonly outline?: FaceOutline | undefined;
  readonly issue?: string | undefined;
  readonly pending?: boolean;
}

export interface Draft extends SketchDraft {
  readonly phase: "draw";
  readonly input: SizedInput;
  readonly first?: Corner | undefined;
  readonly slotEnd?: Corner | undefined;
  readonly hover?: Corner | undefined;
  readonly moving?: Extract<SizedInput, { shape: "rectangle" }> | undefined;
  readonly beforePick?: Extract<SizedInput, { shape: "rectangle" }> | undefined;
  readonly placed?: boolean;
}

const resolveSketch = ({ input, base: { design } }: Draft) => readSketch(unitInput(input, design.units), design);
export const rectangleStatus = (draft: Draft) =>
  draft.input.shape === "rectangle" && !draft.first && resolveSketch(draft) ? freedom(draft.input) : undefined;
export const placing = (draft: Draft) => (draft.input.shape === "rectangle" ? !!draft.first : !draft.placed);

interface Actions {
  input(field: Field, value: string): void;
  anchor(): void;
  drag(delta: Corner | undefined, done: boolean): void;
  click(point: Corner): void;
  move(point: Corner | undefined): void;
  fit(area: Draft["area"]): void;
  finish(event: SubmitEvent): void;
  cancel(): void;
}

function pickedSize(draft: Draft, first: Corner, point: Corner) {
  const { input, slotEnd, base } = draft;
  const { units } = base.design;
  if (input.shape === "rectangle") return opposite(input, first, point, base.design);
  if (input.shape !== "slot") return byPoints(input, first, point, units);
  return slotEnd && slotSide(input, first, slotEnd, point, units);
}

export function placementInput(draft: Draft) {
  const { input, first, hover, base } = draft;
  if (input.shape === "rectangle" && first && hover) {
    const preview = opposite(input, first, hover, base.design);
    if (preview) return preview;
  }
  return unitInput(input, base.design.units);
}

type Show = (draft: Draft, focus?: string) => void;

export function placedSize(draft: Draft, input: SizedInput): Draft {
  return { ...cancelPick(draft), input, placed: true };
}

function pickSize(draft: Draft, first: Corner, point: Corner, show: Show) {
  const { input, base } = draft;
  const sized = pickedSize(draft, first, point);
  if (!sized || !readSketch(sized, base.design)) {
    if (input.shape === "rectangle")
      show({ ...draft, issue: "Check the typed dimensions and pick a point that gives both sides a positive length." });
    if (input.shape === "slot") show({ ...draft, issue: "Pick a point off the center line to give the slot a width." });
    if (input.shape === "polygon")
      show({ ...draft, issue: "Pick a corner away from the center, or correct the side count." });
    return;
  }
  show(placedSize(draft, sized), sized.shape === "rectangle" ? undefined : ".cad-editor-sketch-confirm");
}

function startPick(draft: Draft, point: Corner, show: Show) {
  const { input, base } = draft;
  if (input.links?.length) return;
  if (input.shape === "rectangle" && (draft.placed || !movable(input) || resolveSketch(draft))) return;
  const beforePick = input.shape === "rectangle" ? input : undefined;
  show({
    ...draft,
    input: atPoint(input, point, base.design.units),
    first: point,
    beforePick,
    placed: false,
    issue: undefined,
  });
}

function pickPoint(draft: Draft, point: Corner, show: Show) {
  const { first, slotEnd, input, base } = draft;
  const { units } = base.design;
  if (!first) return startPick(draft, point, show);
  if (input.shape === "slot" && !slotEnd) {
    const aligned = slotAxis(input, first, point, units);
    if (aligned) show({ ...draft, input: aligned, slotEnd: point, hover: undefined, issue: undefined });
    else show({ ...draft, issue: "Pick two different centers." });
    return;
  }
  pickSize(draft, first, point, show);
}

function dragged(draft: Draft, delta: Corner | undefined, done: boolean): Draft {
  const moved = delta && translated(draft, delta);
  const conflict = moved && moveConflict(draft.base.design, draft.step, unitInput(moved, draft.base.design.units));
  if (conflict)
    return { ...draft, moving: undefined, issue: `That move would break a constraint in ${conflict.name}.` };
  return { ...draft, input: done && moved ? moved : draft.input, moving: done ? undefined : moved, issue: undefined };
}

export function sizedActions(current: () => Draft | undefined, show: Show) {
  return {
    anchor() {
      const draft = current();
      if (!draft || draft.pending || draft.input.shape !== "rectangle") return;
      const input = changeAnchor(draft.input);
      const shape = resolveSketch({ ...draft, input });
      const area = originInView(draft.area, shape) ? draft.area : sheetArea(shape);
      show({ ...draft, input, area, moving: undefined, issue: undefined }, ".cad-editor-sketch-anchor");
    },
    drag(delta: Corner | undefined, done: boolean) {
      const draft = current();
      if (!draft || draft.pending || draft.first) return;
      show(dragged(draft, delta, done));
    },
    click(point: Corner) {
      const draft = current();
      if (!draft || draft.pending) return;
      pickPoint(draft, point, show);
    },
    move(point: Corner | undefined) {
      const draft = current();
      if (draft?.first) show({ ...draft, hover: point });
    },
    input(field: Field, value: string) {
      const draft = current();
      if (draft && !draft.pending) {
        const retain = keepFirst(draft.input, field);
        show({
          ...draft,
          input: editedSize(draft.input, field, value),
          first: retain ? draft.first : undefined,
          beforePick: retain ? draft.beforePick : undefined,
          moving: undefined,
          slotEnd: undefined,
          hover: undefined,
          issue: undefined,
        });
      }
    },
  };
}

const keepFirst = (input: SizedInput, field: Field) =>
  field === "sides" || (input.shape === "rectangle" && (field === "width" || field === "height"));

export function cancelPick({ beforePick, input, ...draft }: Draft): Draft {
  return {
    ...draft,
    input: beforePick ?? input,
    first: undefined,
    slotEnd: undefined,
    hover: undefined,
    issue: undefined,
  };
}

function rectangleSheet({ input, first, base, pending }: Draft, controls: Actions) {
  if (input.shape !== "rectangle") return undefined;
  return {
    units: base.design.units,
    anchored: !!input.anchor,
    label: first ? "" : input.anchor ? "Anchored" : freedom(input),
    ...dimensionNames(input, base.design),
    ...(!first && !pending && movable(input) && { drag: controls.drag }),
  };
}

function axisGuide({ input, first, hover, slotEnd }: Draft): Extract<Curve, { kind: "line" }> | undefined {
  if (input.shape !== "slot" || !first || !hover || slotEnd) return undefined;
  return { kind: "line", item: "axis", from: first, to: hover };
}

export function drawWorkspace(mode: Draft, controls: Actions) {
  const { input, first, slotEnd, hover, area } = mode;
  const { design } = mode.base;
  const units = design.units;
  const displayed = mode.moving ?? input;
  const current = readSketch(unitInput(displayed, units), design);
  const candidate = first && hover ? pickedSize(mode, first, hover) : undefined;
  const drawn = candidate ? readSketch(candidate, design) : current;
  const wantsPlacement = placing(mode);
  return html`<div class="cad-editor-sketch-workspace">
    ${sketchForm({
      sketch: shownCircle(displayed, current, units),
      anchor: controls.anchor,
      units,
      pickedCorner: !!first,
      pickedAxis: !!slotEnd,
      overallLength: drawn?.shape === "slot" ? drawn.overallLength : undefined,
      pending: !!mode.pending,
      issue: mode.issue,
      input: controls.input,
      fit: () => controls.fit(sheetArea(current)),
      canFit: !!current,
      placing: wantsPlacement,
      submit: controls.finish,
      cancel: controls.cancel,
    })}
    <div class="cad-editor-sketch-drawing">
      ${sketchSheet({
        area,
        plane: input.plane,
        face: !!input.face,
        moved: !!input.placement,
        construction: guidesOf(mode),
        projected: projectedOf(mode),
        guide: mode.outline?.path,
        shape: drawn,
        rectangle: drawn?.shape === "rectangle" ? rectangleSheet(mode, controls) : undefined,
        corner: first,
        previewLine: axisGuide(mode),
        pending: !!first || wantsPlacement,
        sizeOnRelease: input.shape === "circle",
        click: controls.click,
        move: controls.move,
      })}
    </div>
  </div>`;
}
