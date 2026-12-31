import { html, nothing } from "lit";
import { keyed } from "lit/directives/keyed.js";
import "./placement-inspector.css";

const AXES = ["x", "y", "z"] as const;
export type PlacementAxis = (typeof AXES)[number];
type AxisValues = readonly [x: number, y: number, z: number];

export type PlacementInspectorView = {
  readonly selectionTitle: string;
  readonly selectionCount: number;
  /** Stable while the same occurrences stay selected, including across placement updates. */
  readonly selectionKey: string;
  readonly values: AxisValues;
} & (
  | { readonly mode: "move" | "rotate" }
  | { readonly mode: "scale"; readonly dimensionsMm: AxisValues; readonly uniform: boolean }
);

export interface PlacementInspectorActions {
  /** The value is in the displayed unit: millimetres, degrees or percent for the current mode. */
  readonly commit: (axis: PlacementAxis, value: number) => void;
  readonly setUniform: (uniform: boolean) => void;
  readonly reset: () => void;
  readonly close: () => void;
}

const PRESENTATION = {
  move: { title: "Position", quantity: "position", unit: "mm", accessibleUnit: "millimetres" },
  rotate: { title: "Rotate", quantity: "rotation", unit: "°", accessibleUnit: "degrees" },
  scale: { title: "Scale", quantity: "scale", unit: "%", accessibleUnit: "percent" },
} as const;

// Hide floating-point noise without rounding small positive scales or dimensions to zero.
const DISPLAY_SIGNIFICANT_DIGITS = 8;

function display(value: number) {
  return String(Number(value.toPrecision(DISPLAY_SIGNIFICANT_DIGITS)));
}

function accepted(value: number, mode: PlacementInspectorView["mode"], shown: string) {
  return Number.isFinite(value) && value !== Number(shown) && (mode !== "scale" || value > 0);
}

function editAxis(
  event: KeyboardEvent,
  mode: PlacementInspectorView["mode"],
  shown: string,
  commit: (value: number) => void,
) {
  if (event.isComposing || !(event.currentTarget instanceof HTMLInputElement)) return;
  const input = event.currentTarget;
  if (event.key === "Escape" && (input.value !== shown || input.validity.badInput)) {
    event.preventDefault();
    input.value = shown;
    return;
  }
  if (event.key !== "Enter") return;
  event.preventDefault();
  const value = input.valueAsNumber;
  input.value = shown;
  if (accepted(value, mode, shown)) commit(value);
}

function axisField(
  view: PlacementInspectorView,
  axis: PlacementAxis,
  index: 0 | 1 | 2,
  commit: PlacementInspectorActions["commit"],
) {
  const shown = display(view.values[index]);
  const { quantity, unit, accessibleUnit } = PRESENTATION[view.mode];
  const letter = axis.toUpperCase();
  return html`<label class="slicer-page-placement-axis" data-unit=${unit}>
    <span class="slicer-page-placement-letter" aria-hidden="true">${letter}</span>
    <input type="number" .step=${"any"} inputmode="decimal" class="text-field slicer-page-placement-field"
      aria-label=${`${letter} ${quantity} (${accessibleUnit})`}
      .value=${shown}
      @keydown=${(event: KeyboardEvent) => editAxis(event, view.mode, shown, (value) => commit(axis, value))}
      @blur=${(event: FocusEvent) => {
        if (event.currentTarget instanceof HTMLInputElement) event.currentTarget.value = shown;
      }}>
    <span class="slicer-page-placement-unit" aria-hidden="true">${unit}</span>
  </label>`;
}

function scaleDetails(view: Extract<PlacementInspectorView, { mode: "scale" }>, actions: PlacementInspectorActions) {
  return html`<dl class="slicer-page-placement-axes" role="group" aria-label="Resulting dimensions in millimetres">
    ${view.dimensionsMm.map(
      (mm, index) => html`<div class="slicer-page-placement-dimension">
        <dt class="slicer-page-placement-dimension-axis">${AXES[index]?.toUpperCase()}</dt>
        <dd class="slicer-page-placement-dimension-value">${display(mm)} mm</dd>
      </div>`,
    )}
  </dl>
  <label class="checkbox">
    <input type="checkbox" .checked=${view.uniform} @change=${(event: Event) => {
      if (!(event.currentTarget instanceof HTMLInputElement)) return;
      const { checked } = event.currentTarget;
      event.currentTarget.checked = view.uniform;
      actions.setUniform(checked);
    }}>
    Uniform scale
  </label>`;
}

function dismiss(event: KeyboardEvent, close: PlacementInspectorActions["close"]) {
  if (event.defaultPrevented || event.isComposing || event.key !== "Escape") return;
  event.preventDefault();
  close();
}

/** Renders controlled values. An unconfirmed edit lives only in its native input. */
export function placementInspector(view: PlacementInspectorView, actions: PlacementInspectorActions) {
  const selection = view.selectionCount === 1 ? view.selectionTitle : `${view.selectionCount} parts`;
  const heading = `${PRESENTATION[view.mode].title} · ${selection}`;
  // A changed selection or mode must not inherit an unconfirmed value from the previous one.
  return keyed(
    `${view.mode}:${view.selectionKey}`,
    html`<section class="slicer-page-placement-inspector" aria-label=${heading}
      data-mode=${view.mode} @keydown=${(event: KeyboardEvent) => dismiss(event, actions.close)}>
      <header class="slicer-page-placement-header">
        <h2 class="slicer-page-placement-title">${heading}</h2>
        ${
          view.mode === "move"
            ? nothing
            : html`<button type="button" class="chip" @click=${actions.reset}>Reset</button>`
        }
        <button type="button" class="chip slicer-page-placement-close" aria-label="Close placement inspector"
          @click=${actions.close}>×</button>
      </header>
      <div class="slicer-page-placement-axes">
        ${axisField(view, "x", 0, actions.commit)}
        ${axisField(view, "y", 1, actions.commit)}
        ${axisField(view, "z", 2, actions.commit)}
      </div>
      ${view.mode === "scale" ? scaleDetails(view, actions) : nothing}
    </section>`,
  );
}
