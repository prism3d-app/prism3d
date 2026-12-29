import { html, nothing, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import type { InvoiceError } from "./invoice-api";
import { heading } from "./presentation";

const failures: Record<InvoiceError, string> = {
  load_failed: "Could not read this invoice.",
  no_access: "You no longer have access to this Parts & supplies action.",
  invoice_pdf_required: "Choose an invoice PDF.",
  invoice_too_large: "This PDF is too large.",
  unreadable_invoice: "This PDF could not be opened. Try an unlocked invoice PDF.",
  unsupported_invoice: "This PDF does not match a supported Bambu Lab or Prusa invoice.",
  invalid_invoice: "This PDF does not contain a supported parts purchase.",
  invalid_selection: "The parts or counts could not be saved. Review your selections and try again.",
  save_failed: "Could not confirm the save. Try again before changing what you entered.",
  stale: "This order changed. Reload it and review what is still outstanding before saving another receipt.",
};

export function action(label: string, run: () => void, kind: "primary" | "secondary" = "secondary", disabled = false) {
  return html`<button type="button" data-action=${kind} ?disabled=${disabled} @click=${run}>${label}</button>`;
}

export function textAction(label: string, run: () => void, expanded?: boolean) {
  return html`<button type="button" class="printers-parts-invoice-link" aria-expanded=${expanded ?? nothing}
    @click=${run}>${label}</button>`;
}

export function feedback(error: InvoiceError, recovery?: TemplateResult) {
  return html`<div class="banner printers-parts-actions" role="alert" tabindex="-1" data-invoice-feedback data-error=${error}>
    <span>${failures[error]}</span>${recovery ?? nothing}
  </div>`;
}

export function invoicePage(
  title: string,
  back: () => void,
  body: TemplateResult,
  options: { readonly backLabel?: string; readonly busy?: boolean; readonly aside?: TemplateResult } = {},
) {
  return html`${heading(title, { label: options.backLabel ?? "Parts & supplies", go: back, disabled: options.busy ?? false })}
    <div class="printers-parts-invoice-layout">
      <div class="printers-parts-invoice-stack">${body}</div>
      ${options.aside ? html`<div class="printers-parts-invoice-stack">${options.aside}</div>` : nothing}
    </div>`;
}

export function facts(values: readonly (readonly [string, string | number])[]) {
  return html`<dl class="printers-parts-invoice-facts">${values.map(
    ([label, value]) => html`
    <div class="printers-parts-invoice-fact">
      <dt class="printers-parts-muted">${label}</dt><dd class="printers-parts-invoice-value">${value}</dd>
    </div>`,
  )}</dl>`;
}

export function onValue(event: Event, accept: (value: string) => void) {
  const target = event.currentTarget;
  if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement) accept(target.value);
}

export function countField(
  label: string,
  value: string,
  invalid: boolean,
  edit: (value: string) => void,
  disabled = false,
) {
  return html`<label class="text-field">
    <span>${label}</span>
    <input type="text" inputmode="numeric" .value=${live(value)} aria-invalid=${invalid}
      ?disabled=${disabled} @input=${(event: Event) => onValue(event, edit)} />
  </label>`;
}
