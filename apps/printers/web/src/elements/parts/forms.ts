import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { type Details, type Item, MAX_COUNT, type Model, type StockKind } from "../../fleet-data/parts-wire";
import type { WriteFailure } from "./api";
import { type DetailsInput, type StockPreview, stockLabels, TEXT_LIMITS } from "./form-data";

export type FitKind = Details["compatibility"]["kind"];
type DetailsError = Exclude<DetailsInput["status"], "ready">;
export type FormError = WriteFailure | DetailsError | "invalid_opening";
export type FormState = { readonly kind: "editing" | "saving" } | { readonly kind: "error"; readonly error: FormError };

interface FormActions {
  readonly state: FormState;
  readonly cancel: () => void;
  readonly reload: () => void;
  readonly input: () => void;
  readonly submit: (form: FormData) => void;
}

const messages: Record<FormError, string> = {
  conflict:
    "This item changed since you opened this form. Reload the item and review the latest values before trying again.",
  invalid: "Some details were refused. Check your entries and try again.",
  quantity: "That quantity could not be saved. Check the count and note, or reload the item to review its stock.",
  missing: "This item is no longer available.",
  no_access: "You no longer have access to Parts & supplies.",
  save_failed: "Could not save this change.",
  name_required: "Enter an item name.",
  invalid_opening: "Enter a whole on-hand count of zero or more.",
  invalid_reorder: "Enter a whole reorder level of zero or more, or leave it blank.",
  models_required: "Select at least one printer model.",
  invalid_price: "Enter a three-letter currency followed by a decimal amount, for example EUR 14.90.",
};

export function formBlocked(state: FormState) {
  return state.kind === "saving" || (state.kind === "error" && state.error === "conflict");
}

function onSubmit(event: SubmitEvent, actions: FormActions) {
  event.preventDefault();
  if (event.currentTarget instanceof HTMLFormElement && !formBlocked(actions.state)) {
    actions.submit(new FormData(event.currentTarget));
  }
}

function formFeedback({ state, reload }: FormActions, canRetry: boolean) {
  if (state.kind !== "error") return nothing;
  const error = state.error;
  return html`<div class="banner printers-parts-actions" role="alert" tabindex="-1" data-parts-feedback data-error=${error}>
    <span>${messages[error]}</span>
    ${
      error === "conflict" || error === "quantity"
        ? html`<button type="button" data-action="secondary" @click=${reload}>Reload item</button>`
        : nothing
    }
    ${
      error === "save_failed"
        ? html`<button type="submit" data-action="secondary" ?disabled=${!canRetry}>Try again</button>`
        : nothing
    }
  </div>`;
}

function formActions(label: string, actions: FormActions, disabled = false) {
  const saving = actions.state.kind === "saving";
  return html`<div class="printers-parts-actions">
    <button type="submit" data-action="primary" ?disabled=${disabled || formBlocked(actions.state)}>
      ${saving ? "Saving…" : label}
    </button>
    <button type="button" data-action="secondary" ?disabled=${saving} @click=${actions.cancel}>Cancel</button>
  </div>`;
}

function form(label: string, contents: TemplateResult, actions: FormActions, canSave = true) {
  return html`<form class="printers-parts-card printers-parts-narrow" aria-label=${label}
      aria-busy=${actions.state.kind === "saving"} @input=${actions.input}
      @submit=${(event: SubmitEvent) => onSubmit(event, actions)}>
    <fieldset class="printers-parts-fields" ?disabled=${formBlocked(actions.state)}>
      ${contents}
    </fieldset>
    ${formFeedback(actions, canSave)}
    ${formActions(label, actions, !canSave)}
  </form>`;
}

interface Fits {
  readonly kind: FitKind;
  readonly models: readonly Model[];
  readonly choose: (kind: FitKind) => void;
}

function fitsFields({ kind, models, choose }: Fits, value: Details["compatibility"] | undefined) {
  const checked = new Set(value?.kind === "models" ? value.models : []);
  const missing = [...checked].filter((id) => !models.some((model) => model.id === id));
  const choices = [...models, ...missing.map((id) => ({ id, name: "Unavailable model" }))];
  return html`
    <label class="text-field">
      Fits
      <select name="fits" .value=${kind} @change=${(event: Event) => chooseFit(event, choose)}>
        <option value="unknown">Not recorded</option>
        <option value="universal">Any printer</option>
        <option value="models">Specific printer models</option>
      </select>
    </label>
    <fieldset class="printers-parts-fields" ?hidden=${kind !== "models"} ?disabled=${kind !== "models"}>
      <legend>Printer models</legend>
      ${
        choices.length
          ? repeat(
              choices,
              ({ id }) => id,
              ({ id, name }) => html`<label class="checkbox">
              <input type="checkbox" name="models" value=${id} ?checked=${checked.has(id)}> ${name}
            </label>`,
            )
          : html`<p class="printers-parts-muted">No printer models are available.</p>`
      }
    </fieldset>`;
}

function chooseFit(event: Event, choose: Fits["choose"]) {
  if (!(event.currentTarget instanceof HTMLSelectElement)) return;
  const kind = event.currentTarget.value;
  if (kind === "unknown" || kind === "universal" || kind === "models") choose(kind);
}

interface TextField {
  readonly name: keyof typeof TEXT_LIMITS | "last_paid";
  readonly label: string;
  readonly value?: string | null;
  readonly placeholder?: string;
  readonly required?: boolean;
}

function textField({ name, label, value, placeholder, required }: TextField) {
  return html`<label class="text-field">
    ${label}
    <input name=${name} value=${value ?? ""} placeholder=${placeholder ?? nothing} ?required=${required ?? false}
      maxlength=${name === "last_paid" ? nothing : TEXT_LIMITS[name]}>
  </label>`;
}

export function detailsForm(item: Item | undefined, fits: Fits, actions: FormActions) {
  const cost = item?.last_paid;
  return form(
    item ? "Save changes" : "Add item",
    html`
    ${textField({ name: "name", label: "Name", value: item?.name ?? null, placeholder: "Cable clips", required: true })}
    ${
      item
        ? html`<p class="printers-parts-hint">To change the count, use Change count on the item so it is recorded.</p>`
        : html`<label class="text-field">On hand
            <input type="number" name="on_hand" min="0" max=${MAX_COUNT} step="1" placeholder="12" required>
          </label>
          <p class="printers-parts-hint">Everything below is optional.</p>`
    }
    ${fitsFields(fits, item?.compatibility)}
    ${textField({ name: "location", label: "Shelf or bin (optional)", value: item?.location ?? null })}
    ${textField({ name: "unit", label: "Unit (optional)", value: item?.unit ?? null })}
    <label class="text-field">Reorder at (optional)
      <input type="number" name="reorder_level" value=${item?.reorder_level ?? ""} min="0" max=${MAX_COUNT} step="1">
    </label>
    <p class="printers-parts-hint">Shows Needs reorder when this many or fewer are on hand. Prism3D doesn’t place orders.</p>
    ${textField({ name: "part_number", label: "Part number (optional)", value: item?.part_number ?? null })}
    ${textField({ name: "last_paid", label: "Last paid (optional)", value: cost ? `${cost.currency} ${cost.amount}` : null, placeholder: "EUR 14.90" })}
    ${textField({ name: "seller", label: "Purchased from (optional)", value: item?.seller ?? null })}
  `,
    actions,
  );
}

interface StockActions extends FormActions {
  readonly mode: StockKind;
  readonly preview: StockPreview;
  readonly choose: (kind: StockKind) => void;
  readonly quantity: (text: string) => void;
}

const stockKinds: readonly StockKind[] = ["use", "receipt", "return", "correction"];

export function stockForm(item: Item, actions: StockActions) {
  const { mode, preview } = actions;
  return form(
    "Save",
    html`
    <h2 class="printers-parts-title">${item.name}</h2>
    <p class="printers-parts-muted">${item.on_hand} on hand</p>
    <div class="printers-parts-segments" role="group" aria-label="Count action">
      ${stockKinds.map(
        (kind) => html`
        <button type="button" class="printers-parts-segment" aria-pressed=${mode === kind}
          @click=${() => actions.choose(kind)}>${stockLabels[kind].action}</button>`,
      )}
    </div>
    <label class="text-field">${stockLabels[mode].quantity}
      <input type="number" name="quantity" min=${mode === "correction" ? 0 : 1} max=${MAX_COUNT} step="1" required
        aria-invalid=${preview.status !== "ready" && preview.status !== "empty"}
        @input=${(event: Event) => {
          if (event.currentTarget instanceof HTMLInputElement) actions.quantity(event.currentTarget.value);
        }}>
    </label>
    ${stockPreview(item.on_hand, preview)}
    ${textField({ name: "note", label: "Note (optional)" })}
  `,
    actions,
    preview.status === "ready",
  );
}

function stockPreview(current: number, preview: StockPreview) {
  if (preview.status === "empty") return nothing;
  if (preview.status === "ready") {
    return html`<p role="status" class="printers-parts-muted" data-count=${preview.count}>
      On hand goes from ${current} to ${preview.count}.
    </p>`;
  }
  const message =
    preview.status === "underflow"
      ? current > 0
        ? `Only ${current} on hand. Use ${current} or fewer, or correct the count first.`
        : "None on hand. Receive, return or correct the count first."
      : "Enter a whole quantity that keeps the on-hand count within range.";
  return html`<p class="banner printers-parts-quantity-error" role="alert" data-error=${preview.status}>${message}</p>`;
}
