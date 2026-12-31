import { html, type TemplateResult } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import { MODEL_EXTENSIONS } from "../../open/kinds";
import type { Item, Notice } from "../../open/worker-side";
import { noticeRows } from "./notices";
import { plateLabel } from "./server-slice";

export interface PlateChoice {
  readonly id: EditorPlateId;
  readonly number: number;
  readonly name: string | null;
  readonly locked: boolean;
}
type NamedPart = Pick<Item, "name" | "index" | "ref">;

export function partName({ name, index, ref }: NamedPart) {
  const sourceName = name || `Part ${index + 1}`;
  return ref?.copy === undefined ? sourceName : `${sourceName} (copy ${ref.copy})`;
}
export const modelAccept = MODEL_EXTENSIONS.map((extension) => `.${extension}`).join(",");
export const partFileChoice = { extensions: MODEL_EXTENSIONS, noun: "model to add", history: true };

export function intakeMessage(status: string) {
  switch (status) {
    case "too-large":
    case "capacity":
      return "This file or the combined model exceeds what Slicer can hold.";
    case "unplaced":
      return "Slicer couldn’t determine the part positions in this file.";
    case "library-access":
      return "You no longer have access to this Library revision.";
    default:
      return "Slicer couldn’t add parts from this file.";
  }
}

export function partRefusal(title: string, message: string, close: () => void) {
  return html`
    <h2 class="slicer-page-name">${title}</h2>
    <p class="slicer-page-caption" role="alert">${message}</p>
    <button type="button" data-action="primary" @click=${close} autofocus>Back to plate</button>`;
}

export function readingParts(name: string, close: () => void) {
  return html`
    <h2 class="slicer-page-name">Reading <bdi>${name}</bdi>…</h2>
    <progress aria-label="Reading parts"></progress>
    <button type="button" data-action="secondary" @click=${close} autofocus>Cancel</button>`;
}

export function reviewAddedPart(part: NamedPart, warnings: readonly Notice[], close: () => void) {
  return html`<h2 class="slicer-page-name"><bdi>${partName(part)}</bdi></h2>
    <div class="slicer-page-warning-scroll" role="region" aria-label="Unreadable items" tabindex="0">
      <ul class="slicer-page-warning-list">${noticeRows(warnings)}</ul>
    </div>
    <button type="button" data-action="primary" @click=${close} autofocus>Back to plate</button>`;
}

export function reviewParts(
  name: string,
  staged: { count: number; warnings: readonly Notice[] },
  accept: () => void,
  close: () => void,
) {
  return html`
    <h2 class="slicer-page-name">Review imported parts</h2>
    <p class="slicer-page-caption"><bdi>${name}</bdi> · ${staged.count} ${staged.count === 1 ? "part" : "parts"}</p>
    <ul class="slicer-page-warning-list">${noticeRows(staged.warnings)}</ul>
    <div class="slicer-page-plate-dialog-actions">
      <button type="button" data-action="primary" @click=${accept}>Continue with warnings</button>
      <button type="button" data-action="secondary" @click=${close} autofocus>Cancel</button>
    </div>`;
}

export function partActions(
  part: NamedPart,
  { move, copy, remove }: { move: (() => void) | undefined; copy: (() => void) | undefined; remove: () => void },
  close: () => void,
) {
  return html`
    <h2 class="slicer-page-name"><bdi>${partName(part)}</bdi></h2>
    ${copy ? html`<button type="button" data-action="secondary" @click=${copy}>Copy…</button>` : ""}
    <button type="button" data-action="secondary" ?disabled=${!move} @click=${move}>Move to another plate…</button>
    <button type="button" data-action="secondary" @click=${remove}>Remove part</button>
    <button type="button" data-action="secondary" @click=${close} autofocus>Cancel</button>`;
}

export function movePartOptions(
  part: NamedPart,
  source: PlateChoice,
  destinations: readonly PlateChoice[],
  move: (id: EditorPlateId | null) => void,
  close: () => void,
): TemplateResult {
  return html`
    <h2 class="slicer-page-name">Move to another plate</h2>
    <p class="slicer-page-caption"><bdi>${partName(part)}</bdi> · From ${plateLabel(source.number)}</p>
    <p class="slicer-page-caption">Select a destination.</p>
    <div class="slicer-page-plate-dialog-actions">
      ${destinations.map(
        ({ id, number, name, locked }) => html`<button type="button" class="chip" @click=${() => move(id)}>
          ${plateLabel(number)} ${name ?? ""}${locked ? " · Locked" : ""}</button>`,
      )}
      ${source.locked ? html`<button type="button" class="chip" @click=${() => move(null)}>New plate</button>` : ""}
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
