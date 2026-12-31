import { html, nothing } from "lit";
import type { OpenModel } from "../../open/open-model";

export function historyKey(event: KeyboardEvent) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey === event.metaKey) return;
  if (event.target instanceof Element && event.target.closest("input,textarea,select,[contenteditable]")) return;
  if (event.key.toLowerCase() !== "z") return;
  return event.shiftKey ? "redo" : "undo";
}

function historyButton(label: "Undo" | "Redo", enabled: boolean, click: () => void) {
  return html`<button type="button" data-action="secondary" class="slicer-page-history-icon" aria-label=${label}
    title=${label} aria-disabled=${!enabled} @click=${click}>
    <svg class="slicer-page-history-glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor"
      stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M3 11h12a5 5 0 0 1 0 10h-3M3 11l5-5m-5 5 5 5"
        transform=${label === "Redo" ? "translate(24 0) scale(-1 1)" : nothing}></path>
    </svg>
  </button>`;
}

export function documentActions(model: OpenModel, confirmDiscard: (event: Event) => void) {
  const { undo, redo, discard } = model.history;
  return html`<div class="slicer-page-plate-history" role="group" aria-label="Plate edit history">
      ${historyButton("Undo", undo, () => model.command({ type: "undo" }))}
      ${historyButton("Redo", redo, () => model.command({ type: "redo" }))}
    </div>
    <button type="button" data-action="secondary" class="slicer-page-discard" aria-haspopup="dialog"
      aria-disabled=${!discard} @click=${confirmDiscard}>Discard changes</button>`;
}

export const discardTitle = "Discard changes?";

export function discardPrompt(
  model: OpenModel,
  revision: number | undefined,
  cancel: () => boolean,
  discard: () => boolean,
) {
  return html`
    <h2 class="slicer-page-name">${discardTitle}</h2>
    <p class="slicer-page-caption">Restore <bdi>${model.name}</bdi>${revision === undefined ? " to how it opened" : ` · Revision ${revision} to its saved state`}.
      This removes the changes in this browser. The ${revision === undefined ? "device file" : "Library revision"} stays unchanged.</p>
    <div class="slicer-page-plate-dialog-actions">
      <button type="button" data-action="primary" @click=${cancel} autofocus>Cancel</button>
      <button type="button" data-action="secondary" @click=${() => {
        if (cancel()) discard();
      }}>Discard changes</button>
    </div>`;
}
