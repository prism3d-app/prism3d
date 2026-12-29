import { html } from "lit";
import type { Step } from "../../design/design";
import type { DesignState } from "../../design/history";
import type { OpenDesign } from "../../open/open-design";
import { readSketch, type SketchInput } from "../../sketch/sketch";
import { sketchForm } from "./sketch-controls";
import type { FaceOutline } from "./sketch-face";
import { byPoints, type Corner, type Field, unitInput } from "./sketch-input";
import { sheetArea, sketchSheet } from "./sketch-sheet";

export interface Draft {
  readonly phase: "draw";
  readonly base: DesignState;
  readonly open: OpenDesign;
  readonly input: SketchInput;
  readonly step?: Step;
  readonly area: ReturnType<typeof sheetArea>;
  readonly outline?: FaceOutline | undefined;
  readonly first?: Corner | undefined;
  readonly hover?: Corner | undefined;
  readonly issue?: string | undefined;
  readonly pending?: boolean;
  readonly placed?: boolean;
}

export const resolveSketch = ({ input, base: { design } }: Draft) => readSketch(unitInput(input, design.units), design);
export const placing = (draft: Draft) => draft.input.shape === "circle" && !draft.placed;

interface Actions {
  input(field: Field, value: string): void;
  click(point: Corner): void;
  move(point: Corner | undefined): void;
  fit(area: Draft["area"]): void;
  finish(event: SubmitEvent): void;
  cancel(): void;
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
