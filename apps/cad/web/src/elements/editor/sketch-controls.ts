import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { Units } from "../../design/design";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import { linkedPosition, linkedRadius } from "./link-fields";
import { movementStatus } from "./move-draft";
import { definition, freedom, movable } from "./rectangle-draft";
import { type Field, type SizedInput, sizeIn, type Tool, tools } from "./sketch-input";
import type { Drawing } from "./sketch-mode";
import { planeAxes } from "./sketch-sheet";

const fields = {
  rectangle: ["x", "y", "width", "height"],
  circle: ["x", "y", "diameter"],
  slot: ["x", "y", "spacing", "width", "angle"],
  polygon: ["x", "y", "sides", "radius", "angle"],
} as const;

export function drawTools(active: Tool, choose: (shape: Tool) => void, pending: boolean, available: readonly Tool[]) {
  return html`<div class="cad-editor-sketch-actions" role="group" aria-label="Draw tools">
    ${available.map(
      (shape) => html`
      <button type="button" class="chip cad-editor-sketch-plane-choice" aria-pressed=${shape === active}
        ?disabled=${pending} @click=${() => choose(shape)}>${tools[shape]}</button>`,
    )}
  </div>`;
}

export function drawingMode(
  shape: Tool | undefined,
  change: ((shape: Tool) => void) | undefined,
  pending: boolean,
  cancel: () => void,
  available: readonly Tool[],
) {
  return html`
    ${shape && change ? drawTools(shape, change, pending, available) : nothing}
    <span class="cad-editor-sketch-mode">${shape ? tools[shape] : "Sketch plane"}</span>
    <button type="button" class="chip" @click=${cancel} ?disabled=${pending}>Cancel sketch</button>`;
}

export function drawingStatus(draft?: Drawing, rectangleStatus?: string) {
  if (rectangleStatus) return html`<p class="cad-editor-selection">${rectangleStatus} · Closed outline</p>`;
  const input = draft?.input;
  const movement = movementStatus(draft);
  const base = `${input?.plane.toUpperCase()} plane`;
  const plane = input?.face ? "Selected face" : input?.placement ? `Moved ${base}` : base;
  const message = input ? `${plane} · ${tools[input.shape]}` : "Choose a sketch plane";
  return html`<p class="cad-editor-selection">${message}${movement ? ` · ${movement}` : nothing}</p>`;
}

function drawingHint(input: SizedInput, pickedPoint: boolean, pickedAxis: boolean) {
  if (input.links?.length)
    return "Linked values follow an earlier sketch. Remove the link in Other constraints to edit them.";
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
    ? "Type a size to fix it. Pick the opposite corner for any remaining size, or press Enter to place both."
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

interface SketchForm extends FormActions {
  readonly sketch: SizedInput;
  readonly anchor: () => void;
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

type Rectangle = Extract<SizedInput, { shape: "rectangle" }>;

function rectangleHint(input: Rectangle) {
  if (input.equalSides)
    return "Equal sides. Editing either size changes both. Remove the relation in Constraints to size them separately.";
  if (input.anchor) return "The lower-left corner is anchored at the origin. Remove the anchor to move it.";
  if (!movable(input)) return "Edit the corner formulas to move the rectangle. Enter coordinates to allow dragging.";
  if (input.driving === "both")
    return "The width and height are fixed. Drag the rectangle or edit its corner to move it.";
  return "Drag to move. Type a width or height to fix that size.";
}

function anchorControl(input: Rectangle, { pending, anchor }: SketchForm) {
  if (!input.anchor && !movable(input)) return nothing;
  return html`
    ${input.anchor ? nothing : html`<p class="cad-editor-sketch-note">Anchor the lower-left corner to keep it at the origin.</p>`}
    <div class="cad-editor-sketch-actions">
      <button class="cad-editor-sketch-anchor" type="button" data-action="secondary"
        ?disabled=${pending} @click=${anchor}>${input.anchor ? "Remove anchor" : "Anchor to origin"}</button>
    </div>`;
}

function fixedField(input: SizedInput, field: Field) {
  if (input.shape === "rectangle") return !!input.anchor && (field === "x" || field === "y");
  return field === "diameter" ? linkedRadius(input, "rim") : linkedPosition(input);
}

function sizeLabels(sketch: SizedInput) {
  const [x, y] = sketch.face || sketch.placement ? ["U", "V"] : planeAxes[sketch.plane];
  const position = sketch.shape === "rectangle" ? "Corner" : "Center";
  return {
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
}

export function editableSizeField(sketch: SizedInput, path: string) {
  const field = fields[sketch.shape].find((field) => path === `input.${field}`);
  if (field && !fixedField(sketch, field))
    return { label: sizeLabels(sketch)[field], selector: `#cad-sketch-${field}` };
  return undefined;
}

function sizeFields({ sketch, input, units, pending }: SketchForm) {
  const labels = sizeLabels(sketch);
  const value: Readonly<Partial<Record<Field, string>>> = displayedFields(sketch);
  const change = (field: Field, { currentTarget }: Event) => {
    if (currentTarget instanceof HTMLInputElement) input(field, currentTarget.value);
  };
  return html`<div class="cad-editor-sketch-fields">
        ${repeat(
          fields[sketch.shape],
          (field) => field,
          (field) => html`<label class="cad-editor-inspection-field">${labels[field]}
            <input class="cad-editor-inspection-input" id=${`cad-sketch-${field}`} type="text"
              autocomplete="off" maxlength=${MAX_FORMULA_LENGTH} placeholder=${fieldPlaceholders[field] ?? units} .value=${value[field] ?? ""}
              ?disabled=${pending || fixedField(sketch, field)} @input=${(event: Event) => change(field, event)}>
          </label>`,
        )}
      </div>`;
}

function displayedFields(sketch: SizedInput) {
  if (sketch.shape !== "rectangle" || !sketch.equalSides) return sketch;
  const size = sketch[sketch.equalSides];
  return { ...sketch, width: size, height: size };
}

function sizeSummary(options: SketchForm) {
  const { sketch, placing, canFit, pickedCorner, pickedAxis } = options;
  if (sketch.shape === "rectangle" && !placing && canFit) {
    return {
      title: freedom(sketch),
      hint: rectangleHint(sketch),
      state: definition(sketch),
      anchor: anchorControl(sketch, options),
    };
  }
  return {
    title: tools[sketch.shape],
    hint: drawingHint(sketch, pickedCorner, pickedAxis),
    state: nothing,
    anchor: nothing,
  };
}

export function sketchForm(options: SketchForm) {
  const { sketch, units, overallLength, pending, issue, fit, canFit, placing, submit, cancel } = options;
  const name = tools[sketch.shape];
  const { title, hint, state, anchor } = sizeSummary(options);
  return html`
    <form class="cad-editor-sketch-card" aria-label=${name} @submit=${submit} data-definition=${state}>
      <h2 class="cad-editor-sketch-title" aria-live="polite">${title}</h2>
      <p class="cad-editor-sketch-note">${hint}</p>
      ${sizeFields(options)}
      ${anchor}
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
