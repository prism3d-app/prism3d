import { html, nothing } from "lit";
import { live } from "lit/directives/live.js";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import { readSketch } from "../../sketch/sketch";
import { guidesOf } from "./construction-guides";
import { type DimensionActions, type DimensionDraft, dimensionStart } from "./dimension-actions";
import { type DimensionTarget, resizeDimension } from "./dimension-draft";
import { namedSizes } from "./named-size";
import { finished, outlineOf } from "./offset-draft";
import { areaWith } from "./projection-pick";
import { projectedOf } from "./projection-source";
import { dimensionNames } from "./rectangle-dimensions";
import { freedom } from "./rectangle-draft";
import { sizeIn } from "./sketch-input";
import type { Drawing } from "./sketch-mode";
import { sketchSheet } from "./sketch-sheet";

const labels = { width: "Width", height: "Height", radius: "Radius", diameter: "Diameter", length: "Length" };

export function dimensionTool(
  draft: Drawing,
  targets: readonly DimensionTarget[],
  open: (mode: DimensionDraft, focus: string) => void,
) {
  const [selected] = targets;
  if (!selected) return nothing;
  const start = () => open({ phase: "dimension", draft, targets, selected, stage: { kind: "select" } }, dimensionStart);
  return html`<button type="button" class="chip cad-editor-dimension-tool" @click=${start}>Dimension</button>`;
}

function geometry({ draft, targets, selected }: DimensionDraft, actions: DimensionActions) {
  const change = ({ currentTarget }: Event) => {
    if (currentTarget instanceof HTMLSelectElement) actions.choose(targets[currentTarget.selectedIndex]);
  };
  return html`
    <h2 class="cad-editor-sketch-title">Dimensions</h2>
    <p class="cad-editor-sketch-note">Pick an edge or curve on the sketch, or select it here.</p>
    <label class="cad-editor-inspection-field">Geometry
      <select class="cad-editor-inspection-input cad-editor-dimension-geometry" @change=${change}>
        ${targets.map((target) => html`<option .selected=${live(target === selected)}>${target.label}</option>`)}
      </select>
    </label>
    <div class="cad-editor-sketch-actions">
      <button type="submit" data-action="primary">Edit ${selected.field} · ${sizeIn(selected.mm, draft.base.design.units)}</button>
    </div>`;
}

function controls(mode: DimensionDraft, actions: DimensionActions) {
  const { selected, stage, draft } = mode;
  if (stage.kind === "select") return geometry(mode, actions);
  const { design } = draft.base;
  if (stage.kind === "link") return namedSizes(design, actions.use, "length");
  const change = ({ currentTarget }: Event) => {
    if (currentTarget instanceof HTMLInputElement) actions.input(currentTarget.value);
  };
  return html`
    <h2 class="cad-editor-sketch-title">Edit ${selected.field}</h2>
    <p class="cad-editor-sketch-note">${selected.label} · ${sizeIn(selected.mm, design.units)}</p>
    <label class="cad-editor-inspection-field">${labels[selected.field]}
      <input type="text" class="cad-editor-inspection-input cad-editor-dimension-value"
        autocomplete="off" maxlength=${MAX_FORMULA_LENGTH} placeholder=${design.units}
        aria-invalid=${stage.invalid} .value=${stage.value} @input=${change}>
    </label>
    ${
      stage.invalid
        ? html`<p class="cad-editor-sketch-error" role="alert" data-error="invalid-dimension">
      Enter a positive length that keeps the outline usable.</p>`
        : nothing
    }
    <div class="cad-editor-sketch-actions">
      <button type="submit" data-action="primary">Set dimension</button>
      <button type="button" data-action="secondary" ?disabled=${!design.parameters.length}
        @click=${actions.link}>Link named size</button>
    </div>`;
}

function previewOf({ stage, selected, draft }: DimensionDraft) {
  if (stage.kind !== "edit" || stage.value === selected.source) return undefined;
  return resizeDimension(draft, selected, stage.value);
}

export function dimensionCanvas(
  draft: Drawing,
  preview: Drawing | undefined,
  items: readonly string[],
  click: DimensionActions["click"],
) {
  const input = finished(preview ?? draft);
  const { design } = draft.base;
  const shape = readSketch(input, design);
  const curves = (shape && outlineOf(shape)) ?? [];
  const chosen = curves
    .filter(({ item }) => items.includes(item))
    .map((curve) => ({ curve, state: "chosen" }) as const);
  return sketchSheet({
    area: areaWith(draft.area, curves),
    plane: input.plane,
    face: !!input.face,
    moved: !!input.placement,
    guide: draft.outline?.path,
    shape,
    rectangle:
      input.shape === "rectangle"
        ? { units: design.units, anchored: !!input.anchor, label: freedom(input), ...dimensionNames(input, design) }
        : undefined,
    construction: guidesOf(draft),
    projected: [...projectedOf(draft), ...chosen],
    corner: undefined,
    pending: !!preview,
    sizeOnRelease: false,
    click,
    move: () => {},
  });
}

export function dimensionWorkspace(mode: DimensionDraft, actions: DimensionActions) {
  return html`<div class="cad-editor-sketch-workspace cad-editor-dimension-workspace">
    <form class="cad-editor-sketch-card" aria-label="Dimensions" @submit=${actions.submit}>
      ${controls(mode, actions)}
      <div class="cad-editor-sketch-actions">
        <button type="button" class="cad-editor-dimension-back" data-action="text" @click=${actions.cancel}>
          ${mode.stage.kind === "select" ? "Back to sketch" : "Cancel"}
        </button>
      </div>
    </form>
    <div class="cad-editor-sketch-drawing">${dimensionCanvas(mode.draft, previewOf(mode), [mode.selected.curve.item], actions.click)}</div>
  </div>`;
}
