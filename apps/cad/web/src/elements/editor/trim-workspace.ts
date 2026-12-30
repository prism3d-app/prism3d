import { html } from "lit";
import { live } from "lit/directives/live.js";
import { readSketch } from "../../sketch/sketch";
import { guidesOf } from "./construction-guides";
import { projectedOf } from "./projection-source";
import { sketchSheet } from "./sketch-sheet";
import type { TrimActions } from "./trim-actions";
import type { Offer, TrimDraft } from "./trim-draft";

export function trimTool(start: () => void) {
  return html`<button type="button" class="chip cad-sketch-trim" @click=${start}>Trim or extend</button>`;
}

const about =
  "Choose where an end of the chain should stop: at something it crosses, or at something ahead of it. Pick a marked place on the canvas, or choose one here.";
const none =
  "Neither end of this chain crosses, or points at, another part of the chain, a construction line or a projected edge.";

/** What the chosen stop would do, before it is done. */
function effect({ action, item, end, where }: Offer, mode: TrimDraft) {
  const number = mode.draft.input.segments.findIndex(({ id }) => id === item) + 1;
  const change =
    action === "trim" ? `takes the dashed part off segment ${number}` : `adds the dashed part to segment ${number}`;
  return `The ${end} would be at ${where}. This ${change}. No other segment changes. The new size is saved as a number, in place of any formula.`;
}

function choice(mode: TrimDraft, choose: TrimActions["choose"]) {
  const offer = mode.offers[mode.chosen];
  if (!offer) return html`<p class="cad-editor-sketch-note">${none}</p>`;
  const change = ({ currentTarget }: Event) => {
    if (currentTarget instanceof HTMLSelectElement) choose(currentTarget.selectedIndex);
  };
  return html`<label class="cad-editor-inspection-field">Stop
      <select class="cad-editor-inspection-input" id="cad-trim-stop" @change=${change}>
        ${mode.offers.map(({ label }, at) => html`<option .selected=${live(at === mode.chosen)}>${label}</option>`)}
      </select>
    </label>
    <p class="cad-editor-sketch-note" id="cad-trim-effect">${effect(offer, mode)}</p>`;
}

export function trimWorkspace(mode: TrimDraft, actions: TrimActions) {
  const { draft, offers, chosen } = mode;
  const { input } = draft;
  const offer = offers[chosen];
  return html`<div class="cad-editor-sketch-workspace">
    <form class="cad-editor-sketch-card" aria-label="Trim or extend" @submit=${actions.apply}>
      <h2 class="cad-editor-sketch-title">Trim or extend</h2>
      <p class="cad-editor-sketch-note">${about}</p>
      ${choice(mode, actions.choose)}
      <div class="cad-editor-sketch-actions">
        <button type="submit" data-action="primary" ?disabled=${!offer}>${offer?.action === "extend" ? "Extend" : "Trim"}</button>
        <button type="button" class="cad-trim-done" data-action="secondary" @click=${actions.done}>Done</button>
      </div>
    </form>
    <div class="cad-editor-sketch-drawing">${sketchSheet({
      area: draft.area,
      plane: input.plane,
      face: !!input.face,
      moved: !!input.placement,
      guide: draft.outline?.path,
      shape: readSketch(input, draft.base.design),
      construction: guidesOf(draft),
      projected: projectedOf(draft),
      previewLine: offer?.piece,
      marks: offers.map(({ at }, place) => ({ point: at, chosen: place === chosen })),
      corner: undefined,
      pending: false,
      sizeOnRelease: false,
      click: actions.click,
      move: () => {},
    })}</div>
  </div>`;
}
