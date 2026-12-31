import type { Vector } from "@prism3d/shared/viewport";
import { html } from "lit";
import {
  type DrawLines,
  FILAMENT_IDS,
  type FilamentId,
  type Purpose,
  type SpeedBand,
  type SpeedSlot,
} from "../../toolpath/format";

export type LineType = Purpose | "travel";
export type ColorMode = "Line type" | "Filament" | "Speed";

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
// Speed swatches from the approved Slicer preview.
const speedColors: Record<SpeedSlot, Vector> = {
  0: [58 / 255, 148 / 255, 222 / 255],
  1: [75 / 255, 185 / 255, 109 / 255],
  2: [245 / 255, 203 / 255, 61 / 255],
  3: [249 / 255, 149 / 255, 41 / 255],
  4: [126 / 255, 141 / 255, 158 / 255],
};

export function depositionColor(mode: ColorMode, { filament, purpose, speedSlot }: DrawLines) {
  if (mode === "Speed" && speedSlot !== undefined) return speedColors[speedSlot];
  if (mode === "Filament" && filament !== undefined) return filamentColors[filament];
  return lineColors[purpose][1];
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

export function speedKey(bands: readonly SpeedBand[]) {
  return html`<div class="slicer-page-path-speed" role="group" aria-label="Speed">
    <span aria-hidden="true">Speed</span>
    <ul class="slicer-page-path-key">${bands.map(
      ({ slot, low, high }) => html`<li class="slicer-page-path-type">
        <span>${low === high ? `${low} mm/s` : `${low}–${high} mm/s`}</span>
        ${swatch(speedColors[slot])}
      </li>`,
    )}</ul>
    <p>Commanded feed, not measured printer speed or print time.</p>
  </div>`;
}

export function colorTools(modes: readonly ColorMode[], selected: ColorMode, select: (mode: ColorMode) => void) {
  if (modes.length === 1) return html`<span>Color by <strong>Line type</strong></span>`;
  return html`<div class="slicer-page-path-colors" role="group" aria-label="Color by">
    <span aria-hidden="true">Color by</span>
    ${modes.map(
      (mode) => html`<button type="button" class="chip slicer-page-path-color"
      aria-pressed=${selected === mode} @click=${() => select(mode)}>${mode}</button>`,
    )}
  </div>`;
}
