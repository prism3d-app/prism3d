import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { Units } from "../../design/design";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import type { Plane } from "../../engine/engine";
import type { RectangleInput } from "../../sketch/rectangle";
import { planeAxes, planes } from "./sketch-sheet";

const fields = ["x", "y", "width", "height"] as const;
export type Field = (typeof fields)[number];

interface FormActions {
  readonly submit: (event: SubmitEvent) => void;
  readonly cancel: () => void;
}

export function choosePlane(plane: Plane, choose: (plane: Plane) => void, { submit, cancel }: FormActions) {
  return html`
    <form class="cad-editor-sketch-card" aria-label="Choose a sketch plane" @submit=${submit}>
      <h2 class="cad-editor-sketch-title">Choose a sketch plane</h2>
      <p class="cad-editor-sketch-note">Pick a base plane to draw on.</p>
      <div class="cad-editor-sketch-actions" role="group" aria-label="Base planes">
        ${repeat(
          planes,
          (p) => p,
          (p) => html`<button type="button" class="chip cad-editor-sketch-plane-choice" aria-pressed=${p === plane}
            @click=${() => choose(p)}>${p.toUpperCase()}</button>`,
        )}
      </div>
      <div class="cad-editor-sketch-actions">
        <button type="submit" data-action="primary">Start sketch</button>
        <button type="button" data-action="secondary" @click=${cancel}>Cancel</button>
      </div>
    </form>`;
}

interface RectangleForm extends FormActions {
  readonly rectangle: RectangleInput;
  readonly units: Units;
  readonly pickedCorner: boolean;
  readonly pending: boolean;
  readonly issue: string | undefined;
  readonly input: (field: Field, value: string) => void;
  readonly fit: () => void;
  readonly canFit: boolean;
}

export function rectangleForm({
  rectangle,
  units,
  pickedCorner,
  pending,
  issue,
  input,
  fit,
  canFit,
  submit,
  cancel,
}: RectangleForm) {
  const [x, y] = planeAxes[rectangle.plane];
  const labels = { x: `Corner ${x}`, y: `Corner ${y}`, width: "Width", height: "Height" };
  const change = (field: Field, { currentTarget }: Event) => {
    if (currentTarget instanceof HTMLInputElement) input(field, currentTarget.value);
  };
  return html`
    <form class="cad-editor-sketch-card" aria-label="Rectangle" @submit=${submit}>
      <h2 class="cad-editor-sketch-title">Rectangle</h2>
      <p class="cad-editor-sketch-note">${pickedCorner ? "Place the opposite corner, or type width and height." : "Pick two corners, or enter exact coordinates and size."}</p>
      <div class="cad-editor-sketch-fields">
        ${repeat(
          fields,
          (field) => field,
          (field) => html`<label class="cad-editor-inspection-field">${labels[field]}
            <input class="cad-editor-inspection-input" id=${`cad-sketch-${field}`} type="text"
              autocomplete="off" maxlength=${MAX_FORMULA_LENGTH} placeholder=${units} .value=${rectangle[field]}
              ?disabled=${pending} @input=${(event: Event) => change(field, event)}>
          </label>`,
        )}
      </div>
      ${issue ? html`<p class="cad-editor-sketch-error" role="alert">${issue}</p>` : nothing}
      <div class="cad-editor-sketch-actions">
        <button type="submit" data-action="primary" ?disabled=${pending}>Finish sketch</button>
        <button type="button" data-action="secondary" ?disabled=${pending} @click=${cancel}>Cancel</button>
        <button type="button" data-action="text" ?disabled=${pending || !canFit} @click=${fit}>Fit rectangle</button>
      </div>
    </form>`;
}
