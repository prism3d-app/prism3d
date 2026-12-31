import type { Vector } from "@prism3d/shared/viewport";
import { html } from "lit";
import { type DrawLines, FILAMENT_IDS, type FilamentId, type Purpose } from "../../toolpath/format";

export type LineType = Purpose | "travel";
export type ColorMode = "Line type" | "Filament";

const colorModes: readonly ColorMode[] = ["Line type", "Filament"];
export const lineColors: Record<LineType, readonly [string, Vector]> = {
  outer: ["Outer wall", [1, 0.48, 0.13]],
  inner: ["Inner wall", [1, 0.75, 0.22]],
  sparse: ["Sparse infill", [0.16, 0.66, 0.83]],
  solid: ["Internal solid infill", [0.16, 0.55, 1]],
  top: ["Top surface", [0.73, 0.48, 0.95]],
  bottom: ["Bottom surface", [1, 0.38, 0.43]],
  support: ["Support", [0.26, 0.81, 0.57]],
  other: ["Unclassified", [0.83, 0.86, 0.91]],
  travel: ["Travel", [0.55, 0.63, 0.72]],
};
const filamentColors: Record<FilamentId, Vector> = {
  0: [0.14, 0.56, 0.82],
  1: [1, 0.54, 0.12],
};

export function depositionColor(mode: ColorMode | undefined, { filament, purpose }: DrawLines) {
  return mode === "Filament" && filament !== undefined ? filamentColors[filament] : lineColors[purpose][1];
}

export function swatch(color: Vector) {
  const css = color.map((channel) => Math.round(channel * 255)).join(" ");
  return html`<span class="slicer-page-path-swatch" style=${`--path-color: rgb(${css})`} aria-hidden="true"></span>`;
}

export function filamentKey() {
  return html`<div role="group" aria-label="Filament">
    <span aria-hidden="true">Filament</span>
    <ul class="slicer-page-path-key">${FILAMENT_IDS.map(
      (id) => html`<li class="slicer-page-path-type">
      <span>Filament ${id + 1}</span>${swatch(filamentColors[id])}
    </li>`,
    )}</ul>
    <p>Colors identify filaments in the file, not loaded material.</p>
  </div>`;
}

export function colorTools(selected: ColorMode | undefined, select: (mode: ColorMode) => void) {
  if (!selected) return html`<span>Color by <strong>Line type</strong></span>`;
  return html`<div class="slicer-page-path-colors" role="group" aria-label="Color by">
    <span aria-hidden="true">Color by</span>
    ${colorModes.map(
      (mode) => html`<button type="button" class="chip slicer-page-path-color"
      aria-pressed=${selected === mode} @click=${() => select(mode)}>${mode}</button>`,
    )}
  </div>`;
}
