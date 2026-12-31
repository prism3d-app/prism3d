import { html, type TemplateResult } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import { MODEL_EXTENSIONS } from "../../open/kinds";
import type { PartRef } from "../../open/part-membership";
import type { Item } from "../../open/worker-side";
import { plateLabel } from "./server-slice";

type PlateChoice = { readonly id: EditorPlateId; readonly number: number; readonly name: string | null };
type NamedPart = Pick<Item, "name" | "index">;

export const partName = ({ name, index }: NamedPart) => name || `Part ${index + 1}`;
export const modelAccept = MODEL_EXTENSIONS.map((extension) => `.${extension}`).join(",");
export const partFileChoice = { extensions: MODEL_EXTENSIONS, noun: "model to add", history: true };

export function movePartOptions(
  part: NamedPart,
  source: PlateChoice,
  destinations: readonly PlateChoice[],
  move: (id: EditorPlateId) => void,
  close: () => void,
): TemplateResult {
  return html`
    <h2 class="slicer-page-name">Move to another plate</h2>
    <p class="slicer-page-caption"><bdi>${partName(part)}</bdi> · From ${plateLabel(source.number)}</p>
    <p class="slicer-page-caption">Select a destination.</p>
    <div class="slicer-page-plate-dialog-actions">
      ${destinations.map(
        ({ id, number, name }) => html`<button type="button" class="chip" @click=${() => move(id)}>
          ${plateLabel(number)} ${name ?? ""}</button>`,
      )}
    </div>
    <button type="button" data-action="primary" @click=${close} autofocus>Cancel</button>`;
}

export function addPartOptions(
  destination: PlateChoice,
  device: () => void,
  library: (() => void) | undefined,
  close: () => void,
): TemplateResult {
  return html`
    <h2 class="slicer-page-name">Add part</h2>
    <p class="slicer-page-caption">Add to ${plateLabel(destination.number)} ${destination.name ?? ""}</p>
    <div class="slicer-page-plate-dialog-actions">
      ${library ? html`<button type="button" data-action="primary" @click=${library}>From Library</button>` : ""}
      <button type="button" data-action="primary" @click=${device}>From this device</button>
      <button type="button" data-action="secondary" @click=${close} autofocus>Cancel</button>
    </div>`;
}

export function partKey({ source, plate, index }: PartRef) {
  return `${source}:${plate}:${index}`;
}
