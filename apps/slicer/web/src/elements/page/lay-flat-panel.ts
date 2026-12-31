import { html } from "lit";
import { type FacePlacement, faceMessages } from "../../placement/face-placement";
import "./placement-inspector.css";

export function layFlatPanel(face: FacePlacement, confirm: () => void, again: () => void, cancel: () => void) {
  const message = face.message;
  return html`<div class="slicer-page-placement-overlay">
    <section class="slicer-page-placement-inspector" aria-label="Choose a flat face" data-lay-flat-panel>
      <h2 class="slicer-page-placement-title">Choose a flat face</h2>
      ${
        message
          ? html`<p class="slicer-page-lay-flat-note slicer-page-lay-flat-refusal" role="status">${faceMessages[message]}</p>`
          : html`<p class="slicer-page-lay-flat-note" role="status">Lay the highlighted face on the plate?</p>`
      }
      <div class="slicer-page-plate-dialog-actions">
        ${
          message
            ? html`<button type="button" data-action="primary" data-lay-flat-again @click=${again}>Choose again</button>`
            : html`<button type="button" data-action="primary" @click=${confirm}>Lay flat</button>`
        }
        <button type="button" data-action="secondary" @click=${cancel}>Cancel</button>
      </div>
    </section>
  </div>`;
}
