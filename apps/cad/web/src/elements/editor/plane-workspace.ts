import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { Units } from "../../design/design";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import { tiltAxes } from "../../sketch/placement";
import type { PlaneActions, PlaneDraft, PlaneField } from "./plane-draft";
import { planeAxes, planes } from "./sketch-sheet";

const fields = [
  { field: "distance", label: "Offset", unit: undefined },
  { field: "angle", label: "Tilt", unit: "deg" },
] as const;

function note({ drawing, faceUnavailable }: PlaneDraft) {
  if (drawing) return "Move this sketch’s plane along its direction, or tilt it around one of its axes.";
  return faceUnavailable
    ? "This face can’t be used as a sketch plane. Pick a base plane to draw on."
    : "Pick a base plane to draw on. You can move it along its direction or tilt it around one of its axes.";
}

function basePlanes({ plane, drawing }: PlaneDraft, choose: PlaneActions["plane"]) {
  if (drawing) return html`<p class="cad-editor-sketch-note">Base plane: ${plane.toUpperCase()}</p>`;
  return html`<div class="cad-editor-sketch-actions" role="group" aria-label="Base planes">
    ${repeat(
      planes,
      (p) => p,
      (p) => html`<button type="button" class="chip cad-editor-sketch-plane-choice" aria-pressed=${p === plane}
        @click=${() => choose(p)}>${p.toUpperCase()}</button>`,
    )}
  </div>`;
}

function tiltAxis({ plane, axis }: PlaneDraft, choose: PlaneActions["axis"]) {
  const names = planeAxes[plane];
  return html`<div class="cad-editor-sketch-actions" role="group" aria-label="Tilt around">
    <span class="cad-editor-sketch-note">Tilt around</span>
    ${tiltAxes.map(
      (name, at) => html`<button type="button" class="chip cad-editor-sketch-plane-choice"
        aria-pressed=${name === axis} @click=${() => choose(name)}>${names[at]} axis</button>`,
    )}
  </div>`;
}

export function planeWorkspace(mode: PlaneDraft, units: Units, actions: PlaneActions) {
  const title = mode.drawing ? "Sketch plane" : "Choose a sketch plane";
  const change = (field: PlaneField, { currentTarget }: Event) => {
    if (currentTarget instanceof HTMLInputElement) actions.input(field, currentTarget.value);
  };
  return html`<div class="cad-editor-sketch-workspace">
    <form class="cad-editor-sketch-card" aria-label=${title} @submit=${actions.submit}>
      <h2 class="cad-editor-sketch-title">${title}</h2>
      <p class="cad-editor-sketch-note">${note(mode)}</p>
      ${basePlanes(mode, actions.plane)}
      <div class="cad-editor-sketch-fields">
        ${fields.map(
          ({ field, label, unit }) => html`<label class="cad-editor-inspection-field">${label}
            <input class="cad-editor-inspection-input" id=${`cad-plane-${field}`} type="text" autocomplete="off"
              maxlength=${MAX_FORMULA_LENGTH} placeholder=${unit ?? units} .value=${mode[field]}
              @input=${(event: Event) => change(field, event)}>
          </label>`,
        )}
      </div>
      ${tiltAxis(mode, actions.axis)}
      ${mode.issue ? html`<p class="cad-editor-sketch-error" role="alert">${mode.issue}</p>` : nothing}
      <div class="cad-editor-sketch-actions">
        <button type="submit" data-action="primary">${mode.drawing ? "Use this plane" : "Start sketch"}</button>
        <button type="button" data-action="secondary" @click=${actions.cancel}>Cancel</button>
      </div>
    </form>
  </div>`;
}

export function planeTool(start: () => void) {
  return html`<button type="button" class="chip cad-sketch-plane" @click=${start}>Sketch plane</button>`;
}
