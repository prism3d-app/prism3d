import { html, nothing } from "lit";
import { live } from "lit/directives/live.js";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import { readSketch } from "../../sketch/sketch";
import { guidesOf } from "./construction-guides";
import type { OffsetActions } from "./offset-actions";
import { canReplace, type OffsetDraft, type Outcome, offsetOf, type Reason, type Side, sidesOf } from "./offset-draft";
import { areaWith } from "./projection-pick";
import { projectedOf } from "./projection-source";
import { sketchSheet } from "./sketch-sheet";

export function offsetTool(start: () => void) {
  return html`<button type="button" class="chip cad-sketch-offset" @click=${start}>Offset</button>`;
}

const about =
  "Draw this outline again at a distance from itself. Enter a distance and choose a side, or pick a place on the canvas for the offset to pass through. The dashed outline shows the result before anything changes.";
const sides: Readonly<Record<Side, string>> = {
  outside: "Outside",
  inside: "Inside",
  left: "Left of the way it is drawn",
  right: "Right of the way it is drawn",
};
const other = "Use a smaller distance, or offset to the other side.";
const reasons: Readonly<Record<Reason, string>> = {
  blank: "",
  distance: "Enter a distance greater than zero.",
  curve: "An outline with a Bézier curve can’t be offset, because the offset of a Bézier curve is not one itself.",
  collapse: `At this distance a segment would shrink to nothing. ${other}`,
  gap: `At this distance two segments that meet would no longer reach each other. ${other}`,
  crossing: `At this distance the offset would touch or cross itself. ${other}`,
  unusable: `This offset can’t be drawn as a sketch. ${other}`,
};

/** What applying would do, or why there is nothing to apply. */
function effect(mode: OffsetDraft, outcome: Outcome) {
  if (!outcome.ok) return reasons[outcome.reason];
  const sizes = "The offset’s sizes are saved as numbers.";
  if (mode.result === "replace")
    return `The dashed outline takes the place of this one in the sketch. Nothing is saved until you finish the sketch. ${sizes}`;
  return `This sketch stays as it is and is saved, and the dashed outline is added as a new sketch on the same plane. ${sizes}`;
}

function fields(mode: OffsetDraft, actions: OffsetActions) {
  const replace = canReplace(mode);
  const picked = (pick: (at: number) => void) => (event: Event) => {
    if (event.currentTarget instanceof HTMLSelectElement) pick(event.currentTarget.selectedIndex);
  };
  const typed = ({ currentTarget }: Event) => {
    if (currentTarget instanceof HTMLInputElement) actions.distance(currentTarget.value);
  };
  return html`<div class="cad-editor-sketch-fields">
      <label class="cad-editor-inspection-field">Distance
        <input class="cad-editor-inspection-input" id="cad-offset-distance" type="text" autocomplete="off"
          maxlength=${MAX_FORMULA_LENGTH} placeholder=${mode.draft.base.design.units}
          .value=${mode.distance} @input=${typed}>
      </label>
      <label class="cad-editor-inspection-field">Side
        <select class="cad-editor-inspection-input" id="cad-offset-side" @change=${picked(actions.side)}>
          ${sidesOf(mode).map((side) => html`<option .selected=${live(side === mode.side)}>${sides[side]}</option>`)}
        </select>
      </label>
      <label class="cad-editor-inspection-field">Result
        <select class="cad-editor-inspection-input" id="cad-offset-result"
          @change=${picked((at) => actions.result(at === 1 ? "replace" : "new"))}>
          <option .selected=${live(mode.result === "new")}>Add as a new sketch</option>
          <option .selected=${live(mode.result === "replace")} ?disabled=${!replace}>Replace this outline</option>
        </select>
      </label>
    </div>
    ${
      replace
        ? nothing
        : html`<p class="cad-editor-sketch-note">${
            mode.source.links?.length
              ? "To keep the links to earlier sketches, add this offset as a new sketch."
              : "A saved sketch keeps its kind of outline, so this offset can only be added as a new sketch."
          }</p>`
    }`;
}

export function offsetWorkspace(mode: OffsetDraft, actions: OffsetActions) {
  const { draft, source, issue, pending } = mode;
  const outcome = offsetOf(mode);
  const preview = outcome.ok ? outcome.curves : [];
  return html`<div class="cad-editor-sketch-workspace">
    <form class="cad-editor-sketch-card" aria-label="Offset" @submit=${actions.apply}>
      <h2 class="cad-editor-sketch-title">Offset</h2>
      <p class="cad-editor-sketch-note">${about}</p>
      ${fields(mode, actions)}
      <p class="cad-editor-sketch-note" id="cad-offset-effect" role="status">${effect(mode, outcome)}</p>
      ${issue ? html`<p class="cad-editor-sketch-error" role="alert">${issue}</p>` : nothing}
      <div class="cad-editor-sketch-actions">
        <button type="submit" data-action="primary" ?disabled=${!outcome.ok || !!pending}>Apply offset</button>
        <button type="button" class="cad-offset-cancel" data-action="secondary" ?disabled=${!!pending}
          @click=${actions.cancel}>Cancel offset</button>
      </div>
    </form>
    <div class="cad-editor-sketch-drawing">${sketchSheet({
      area: areaWith(draft.area, preview),
      plane: source.plane,
      face: !!source.face,
      moved: !!source.placement,
      guide: draft.outline?.path,
      shape: readSketch(source, draft.base.design),
      construction: guidesOf(draft),
      projected: [...projectedOf(draft), ...preview.map((curve) => ({ curve, state: "preview" }) as const)],
      corner: undefined,
      pending: !!pending,
      sizeOnRelease: false,
      click: actions.click,
      move: () => {},
    })}</div>
  </div>`;
}
