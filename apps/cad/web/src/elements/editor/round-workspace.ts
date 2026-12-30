import { html, nothing } from "lit";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import { guidesOf } from "./construction-guides";
import { projectedOf } from "./projection-source";
import { type RoundDraft, tryRound } from "./round-draft";
import { type Corner, sizeIn } from "./sketch-input";
import { sketchSheet } from "./sketch-sheet";

export interface RoundActions {
  choose(after: string): void;
  pick(point: Corner, pixelsPerMm: number): void;
  radius(value: string): void;
  apply(event: SubmitEvent): void;
  remove(): void;
  cancel(): void;
}

const canRemove = ({ input, selection }: RoundDraft) => input.rounds?.some(({ after }) => after === selection?.after);

export function roundTool(start: () => void) {
  return html`<button type="button" class="chip cad-sketch-round" @click=${start}>Round corner</button>`;
}

function radiusForm({ selection, draft }: RoundDraft, actions: RoundActions) {
  if (!selection) return nothing;
  return html`<label class="cad-editor-inspection-field">Radius
    <input class="cad-editor-inspection-input" id="cad-round-radius" type="text" autocomplete="off"
      maxlength=${MAX_FORMULA_LENGTH} placeholder=${draft.base.design.units} .value=${selection.radius}
      @input=${({ currentTarget }: Event) => {
        if (currentTarget instanceof HTMLInputElement) actions.radius(currentTarget.value);
      }}>
  </label>
  ${selection.issue ? html`<p role="alert" class="cad-editor-sketch-error">Enter a positive radius that fits both sides without crossing the outline or another round.</p>` : nothing}`;
}

function cornerChoice({ choices, unavailable, selection, draft }: RoundDraft, actions: RoundActions) {
  const { units } = draft.base.design;
  return html`<label class="cad-editor-inspection-field">Sketch corner
    <select class="cad-editor-inspection-input cad-round-choice" @change=${({ currentTarget }: Event) => {
      if (currentTarget instanceof HTMLSelectElement && currentTarget.value) actions.choose(currentTarget.value);
    }}>
      <option value="" disabled ?selected=${!selection}>Choose a corner</option>
      ${choices.map(
        ({ after, point: [x, y] }, index) =>
          html`<option .value=${after} ?selected=${after === selection?.after}>Corner ${index + 1} · ${sizeIn(x, units)}, ${sizeIn(y, units)}</option>`,
      )}
      ${unavailable.map((after) => html`<option .value=${after} ?selected=${after === selection?.after}>Unavailable corner · ${after}</option>`)}
    </select>
  </label>`;
}

export function roundWorkspace(mode: RoundDraft, actions: RoundActions) {
  const { input, draft, original, rounded, selection, choices } = mode;
  const preview = tryRound(mode);
  const shape = preview?.shape ?? rounded ?? original;
  return html`<div class="cad-editor-sketch-workspace">
    <form class="cad-editor-sketch-card" aria-label="Round corner" @submit=${actions.apply}>
      <h2 class="cad-editor-sketch-title">Round corner</h2>
      <p class="cad-editor-sketch-note">Pick where two straight edges meet, then enter a radius.</p>
      ${cornerChoice(mode, actions)}
      ${radiusForm(mode, actions)}
      <div class="cad-editor-sketch-actions">
        ${selection ? html`<button type="submit" data-action="primary">Apply round</button>` : nothing}
        ${canRemove(mode) ? html`<button type="button" data-action="secondary" @click=${actions.remove}>Remove round</button>` : nothing}
        <button type="button" data-action="secondary" @click=${actions.cancel}>Cancel</button>
      </div>
    </form>
    <div class="cad-editor-sketch-drawing">${sketchSheet({
      area: draft.area,
      plane: input.plane,
      face: !!input.face,
      moved: !!input.placement,
      construction: guidesOf(draft),
      projected: projectedOf(draft),
      guide: draft.outline?.path,
      shape,
      corner: undefined,
      pending: false,
      sizeOnRelease: false,
      joints: choices,
      selectedJoint: selection?.after,
      pendingSegment: preview?.id,
      click: actions.pick,
      move: () => undefined,
    })}</div>
  </div>`;
}
