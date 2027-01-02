import { html } from "lit";
import { button } from "../view";

export function prusaChoice(
  id: string,
  canLink: boolean,
  leave: (action: "back" | "prusalink") => void,
  connect: () => void,
) {
  return html`<section class="printers-editor-panel printers-editor-prusa-choice">
    <h2 class="printers-editor-panel-title" tabindex="-1" data-pe-focus="prusa-choice">Prusa</h2>
    <p class="printers-editor-hint">Choose how Prism3D reaches the printer.</p>
    ${connection(
      `${id}-prusalink`,
      "PrusaLink",
      canLink
        ? "On your network, with the printer’s address and API key · shared with the workshop"
        : "PrusaLink models aren’t available.",
      () => leave("prusalink"),
      !canLink,
    )}
    ${connection(
      `${id}-prusa-connect`,
      "Prusa Connect",
      "Through your own Prusa account · private to you, and PrusaLink can be added to share it",
      connect,
    )}
    <div class="printers-editor-actions">${button("Back", () => leave("back"))}</div>
  </section>`;
}

function connection(id: string, name: string, detail: string, choose: () => void, disabled = false) {
  return html`<button type="button" class="printers-editor-row printers-editor-connection"
    aria-label=${name} aria-describedby=${id} ?disabled=${disabled} @click=${choose}>
    <span class="printers-editor-option-text">${name}<small id=${id} class="printers-editor-option-detail">${detail}</small></span>
    <span aria-hidden="true">›</span>
  </button>`;
}
