import { html, nothing } from "lit";
import type { IntakeStatus } from "./invoice-draft";
import { action, feedback, invoicePage, textAction } from "./invoice-ui";

interface IntakeActions {
  readonly back: () => void;
  readonly manual: () => void;
  readonly review: (file: File) => void;
  readonly retry: () => void;
}

function choosePdf(event: Event) {
  if (event.currentTarget instanceof HTMLButtonElement) {
    event.currentTarget.parentElement?.querySelector("input")?.click();
  }
}

function readPdf(event: Event, begin: IntakeActions["review"]) {
  const input = event.currentTarget;
  if (!(input instanceof HTMLInputElement)) return;
  const file = input.files?.[0];
  input.value = "";
  if (file) begin(file);
}

export function invoiceIntake(status: IntakeStatus, actions: IntakeActions) {
  const busy = status.kind === "reading";
  const body = html`<section class="printers-parts-card">
    <h2 class="printers-parts-title">Choose an invoice</h2>
    <p class="printers-parts-muted">PDF invoices from Bambu Lab and Prusa.</p>
    ${busy ? html`<p role="status">Reading invoice…</p>` : nothing}
    ${
      status.kind === "read_error"
        ? feedback(status.error, status.error === "load_failed" ? action("Try again", actions.retry) : undefined)
        : nothing
    }
    <div class="printers-parts-actions">
      <input type="file" hidden aria-label="Choose PDF" accept="application/pdf,.pdf" ?disabled=${busy}
        @change=${(event: Event) => readPdf(event, actions.review)} />
      <button type="button" data-action="primary" ?disabled=${busy} @click=${choosePdf}>Choose PDF</button>
      ${action("Cancel", actions.back)}
    </div>
  </section>`;
  const aside = html`<aside class="printers-parts-card">
    <h2 class="printers-parts-title">Nothing is added yet</h2>
    <p class="printers-parts-muted">You check every line before stock changes. The PDF isn’t kept or logged.</p>
    <div class="printers-parts-actions">${textAction("Add an item by hand", actions.manual)}</div>
  </aside>`;
  return invoicePage("Add from invoice", actions.back, body, { aside });
}
