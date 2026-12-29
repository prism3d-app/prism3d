import { html } from "lit";
import type { Step } from "../../design/design";
import type { DesignState } from "../../design/history";
import type { OpenDesign } from "../../open/open-design";
import { readSketch } from "../../sketch/sketch";
import { sketchForm } from "./sketch-controls";
import type { FaceOutline } from "./sketch-face";
import { atPoint, byPoints, type Corner, type Field, type SizedInput, unitInput } from "./sketch-input";
import { sheetArea, sketchSheet } from "./sketch-sheet";

export interface SketchDraft {
  readonly base: DesignState;
  readonly open: OpenDesign;
  readonly step?: Step;
  readonly area: ReturnType<typeof sheetArea>;
  readonly outline?: FaceOutline | undefined;
  readonly issue?: string | undefined;
  readonly pending?: boolean;
}

export interface Draft extends SketchDraft {
  readonly phase: "draw";
  readonly input: SizedInput;
  readonly first?: Corner | undefined;
  readonly hover?: Corner | undefined;
  readonly placed?: boolean;
}

const resolveSketch = ({ input, base: { design } }: Draft) => readSketch(unitInput(input, design.units), design);
export const placing = (draft: Draft) => draft.input.shape === "circle" && !draft.placed;

interface Actions {
  input(field: Field, value: string): void;
  click(point: Corner): void;
  move(point: Corner | undefined): void;
  fit(area: Draft["area"]): void;
  finish(event: SubmitEvent): void;
  cancel(): void;
}

export function sizedActions(current: () => Draft | undefined, show: (draft: Draft, focus?: string) => void) {
  return {
    click(point: Corner) {
      const draft = current();
      if (!draft || draft.pending) return;
      const { first, input } = draft;
      const { units } = draft.base.design;
      if (!first) {
        show({ ...draft, input: atPoint(input, point, units), first: point, placed: false });
        return;
      }
      const sized = byPoints(input, first, point, units);
      if (!readSketch(sized, draft.base.design)) return;
      show(
        { ...draft, input: sized, first: undefined, hover: undefined, issue: undefined, placed: true },
        sized.shape === "circle" ? ".cad-editor-sketch-confirm" : undefined,
      );
    },
    move(point: Corner | undefined) {
      const draft = current();
      if (draft?.first) show({ ...draft, hover: point });
    },
    input(field: Field, value: string) {
      const draft = current();
      if (draft)
        show({
          ...draft,
          input: { ...draft.input, [field]: value },
          first: undefined,
          hover: undefined,
          issue: undefined,
        });
    },
  };
}

export function drawWorkspace(mode: Draft, controls: Actions) {
  const { input, first, hover, area } = mode;
  const { design } = mode.base;
  const units = design.units;
  const current = resolveSketch(mode);
  const drawn = first && hover ? readSketch(byPoints(input, first, hover, units), design) : current;
  const wantsPlacement = placing(mode);
  return html`<div class="cad-editor-sketch-workspace">
    ${sketchForm({
      sketch: input,
      units,
      pickedCorner: !!first,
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
        guide: mode.outline?.path,
        shape: drawn,
        corner: first,
        pending: !!first || wantsPlacement,
        sizeOnRelease: input.shape === "circle",
        click: controls.click,
        move: controls.move,
      })}
    </div>
  </div>`;
}
