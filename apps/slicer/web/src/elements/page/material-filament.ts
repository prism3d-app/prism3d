import { html, nothing } from "lit";
import { styleMap } from "lit/directives/style-map.js";
import type { MaterialEditor } from "../../settings/material-editor";

export type Filament = MaterialEditor["slots"][number];

export function filamentLabel(slot: Filament, index: number) {
  return `${index + 1} · ${slot.name}`;
}

export function swatch({ color }: Filament) {
  if (!color || !/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(color)) return nothing;
  return html`<span class="slicer-page-material-swatch" role="img" aria-label=${`Color ${color}`}
    style=${styleMap({ backgroundColor: color })}></span>`;
}

export function routeProblem(slot: Filament, tool: number | null) {
  if (!slot.tools.length) return "No compatible tool in this printer profile.";
  if (tool === null) return "Choose a tool before slicing with this filament.";
  if (!slot.tools.includes(tool)) return `Tool ${tool + 1} isn’t available for this filament.`;
  return null;
}

function choice(editor: MaterialEditor, index: number, slot: Filament, inherited: number, assign: () => void) {
  const tool = editor.routes[index] ?? null;
  const problem = routeProblem(slot, tool);
  const label = `Filament ${filamentLabel(slot, index)}`;
  const route = tool === null ? "No route" : `Tool ${tool + 1}`;
  return html`
    <div class="slicer-page-material-choice">
      <span class="slicer-page-caption">${index + 1} · ${route}</span>
      <button type="button" class="slicer-page-material-option" @click=${assign}
        ?disabled=${problem !== null} aria-current=${index === inherited ? "true" : "false"}
        aria-label=${`${label} · ${problem ?? route}`}>
        ${swatch(slot)}<bdi>${slot.name}</bdi>
      </button>
      ${problem ? html`<span class="slicer-page-material-note">${problem}</span>` : nothing}
    </div>`;
}

export function paintColor(editor: MaterialEditor, name: string, inherited: number, assign: (slot: number) => void) {
  const current = editor.slots[inherited];
  const unavailable = editor.slots.some((slot, index) => routeProblem(slot, editor.routes[index] ?? null));
  return html`
    <p><bdi>${name}</bdi> · Plate ${editor.plateNumber}</p>
    <p>Assign a filament to unpainted faces on this part. Painted faces keep their own filament even if you change the default.</p>
    <div class="slicer-page-material-row">
      <strong class="slicer-page-name">Part default</strong>
      ${
        current
          ? html`<bdi>${filamentLabel(current, inherited)}</bdi>`
          : html`<span role="alert">Filament ${inherited + 1} isn’t on this plate.</span>`
      }
    </div>
    ${editor.slots.map((slot, index) => choice(editor, index, slot, inherited, () => assign(index)))}
    ${
      unavailable
        ? html`<p>Check the printer profile and choose a compatible tool in Material routing. No loaded spool is required.</p>`
        : nothing
    }`;
}
