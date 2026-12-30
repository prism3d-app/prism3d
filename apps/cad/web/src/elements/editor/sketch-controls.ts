import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { Units } from "../../design/design";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import type { Plane } from "../../engine/engine";
import type { SketchInput } from "../../sketch/sketch";
import { type Field, type Shape, type SizedInput, sizeIn, tools } from "./sketch-input";
import { planeAxes, planes } from "./sketch-sheet";

const fields = {
  rectangle: ["x", "y", "width", "height"],
  circle: ["x", "y", "diameter"],
  slot: ["x", "y", "spacing", "width", "angle"],
  polygon: ["x", "y", "sides", "radius", "angle"],
} as const;

export function drawTools(
  active: Shape,
  choose: (shape: Shape) => void,
  pending: boolean,
  available: readonly Shape[],
) {
  return html`<div class="cad-editor-sketch-actions" role="group" aria-label="Draw tools">
    ${available.map(
      (shape) => html`
      <button type="button" class="chip cad-editor-sketch-plane-choice" aria-pressed=${shape === active}
        ?disabled=${pending} @click=${() => choose(shape)}>${tools[shape]}</button>`,
    )}
  </div>`;
}

export function drawingMode(
  shape: Shape | undefined,
  change: ((shape: Shape) => void) | undefined,
  pending: boolean,
  cancel: () => void,
  available: readonly Shape[],
) {
  return html`
    ${shape && change ? drawTools(shape, change, pending, available) : nothing}
    <span class="cad-editor-sketch-mode">${shape ? tools[shape] : "Sketch plane"}</span>
    <button type="button" class="chip" @click=${cancel} ?disabled=${pending}>Cancel sketch</button>`;
}

export function drawingStatus(input?: SketchInput) {
  const plane = input?.face ? "Selected face" : `${input?.plane.toUpperCase()} plane`;
  const message = input ? `${plane} · ${tools[input.shape]}` : "Choose a sketch plane";
  return html`<p class="cad-editor-selection">${message}</p>`;
}

function drawingHint(input: SizedInput, pickedPoint: boolean, pickedAxis: boolean) {
  if (input.shape === "polygon")
    return pickedPoint
      ? "Pick a corner to set the radius and angle."
      : "Pick a center and a corner, or enter exact dimensions.";
  if (input.shape === "slot") {
    if (pickedAxis) return "Pick either side of the slot to set its width.";
    return pickedPoint
      ? "Pick the center of the other rounded end."
      : "Pick the centers of both rounded ends, then set the width. Or enter exact dimensions.";
  }
  if (input.shape === "circle")
    return pickedPoint
      ? "Pick a point on the circle or type its diameter."
      : "Pick the center, then size the circle. Or type exact coordinates and diameter.";
  return pickedPoint
    ? "Place the opposite corner, or type width and height."
    : "Pick two corners, or enter exact coordinates and size.";
}

interface FormActions {
  readonly submit: (event: SubmitEvent) => void;
  readonly cancel: () => void;
}

export function confirmFace(label: string, use: () => void, cancel: () => void) {
  return html`<section class="cad-editor-sketch-face-card" aria-label="Sketch on selected face">
    <h2 class="cad-editor-sketch-title">Sketch on selected face</h2>
    <p>${label}</p>
    <p class="cad-editor-sketch-note">The view turns square to this face so you can draw directly on it.</p>
    <div class="cad-editor-sketch-actions">
      <button type="button" class="cad-editor-sketch-use-face" data-action="primary" @click=${use}>Use this face</button>
      <button type="button" data-action="secondary" @click=${cancel}>Cancel</button>
    </div>
  </section>`;
}

export function choosePlane(
  plane: Plane,
  choose: (plane: Plane) => void,
  { submit, cancel }: FormActions,
  faceUnavailable = false,
) {
  return html`
    <form class="cad-editor-sketch-card" aria-label="Choose a sketch plane" @submit=${submit}>
      <h2 class="cad-editor-sketch-title">Choose a sketch plane</h2>
      <p class="cad-editor-sketch-note">${
        faceUnavailable
          ? "This face can’t be used as a sketch plane. Pick a base plane to draw on."
          : "Pick a base plane to draw on."
      }</p>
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

interface SketchForm extends FormActions {
  readonly sketch: SizedInput;
  readonly units: Units;
  readonly pickedCorner: boolean;
  readonly pickedAxis: boolean;
  readonly overallLength: number | undefined;
  readonly pending: boolean;
  readonly issue: string | undefined;
  readonly input: (field: Field, value: string) => void;
  readonly fit: () => void;
  readonly canFit: boolean;
  readonly placing: boolean;
}

function slotLength(shape: SizedInput["shape"], overallLength: number | undefined, units: Units) {
  if (shape !== "slot") return nothing;
  const value = overallLength === undefined ? "—" : sizeIn(overallLength, units);
  return html`<p class="cad-editor-sketch-note">Overall length: <output aria-label="Overall length">${value}</output></p>`;
}

const fieldPlaceholders: Partial<Record<Field, string>> = { angle: "deg", sides: "6" };

export function sketchForm({
  sketch,
  units,
  pickedCorner,
  pickedAxis,
  overallLength,
  pending,
  issue,
  input,
  fit,
  canFit,
  placing,
  submit,
  cancel,
}: SketchForm) {
  const [x, y] = sketch.face ? ["U", "V"] : planeAxes[sketch.plane];
  const name = tools[sketch.shape];
  const position = sketch.shape === "rectangle" ? "Corner" : "Center";
  const labels = {
    x: `${position} ${x}`,
    y: `${position} ${y}`,
    width: "Width",
    height: "Height",
    diameter: "Diameter",
    spacing: "Center spacing",
    angle: "Angle",
    sides: "Sides",
    radius: "Corner radius",
  };
  const value: Readonly<Partial<Record<Field, string>>> = { ...sketch };
  const change = (field: Field, { currentTarget }: Event) => {
    if (currentTarget instanceof HTMLInputElement) input(field, currentTarget.value);
  };
  return html`
    <form class="cad-editor-sketch-card" aria-label=${name} @submit=${submit}>
      <h2 class="cad-editor-sketch-title">${name}</h2>
      <p class="cad-editor-sketch-note">${drawingHint(sketch, pickedCorner, pickedAxis)}</p>
      <div class="cad-editor-sketch-fields">
        ${repeat(
          fields[sketch.shape],
          (field) => field,
          (field) => html`<label class="cad-editor-inspection-field">${labels[field]}
            <input class="cad-editor-inspection-input" id=${`cad-sketch-${field}`} type="text"
              autocomplete="off" maxlength=${MAX_FORMULA_LENGTH} placeholder=${fieldPlaceholders[field] ?? units} .value=${value[field] ?? ""}
              ?disabled=${pending} @input=${(event: Event) => change(field, event)}>
          </label>`,
        )}
      </div>
      ${slotLength(sketch.shape, overallLength, units)}
      ${issue ? html`<p class="cad-editor-sketch-error" role="alert">${issue}</p>` : nothing}
      <div class="cad-editor-sketch-actions">
        <button type="submit" class="cad-editor-sketch-confirm" data-action="primary"
          ?disabled=${pending}>${placing ? `Place ${name.toLowerCase()}` : "Finish sketch"}</button>
        <button type="button" data-action="secondary" ?disabled=${pending} @click=${cancel}>Cancel</button>
        <button type="button" data-action="text" ?disabled=${pending || !canFit} @click=${fit}>Fit ${name.toLowerCase()}</button>
      </div>
    </form>`;
}
