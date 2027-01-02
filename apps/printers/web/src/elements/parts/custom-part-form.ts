import type { ReadValue } from "@prism3d/shared/runtime";
import { html } from "lit";
import type { PrinterModel } from "../../fleet-data/printers";
import { type FitKind, fitsFields } from "./fit-fields";
import { fieldValue, modelCompatibility, TEXT_LIMITS } from "./form-data";
import type { PartKind } from "./individual-api";
import { addition, intakeFeedback, onIntakeSubmit, type PartDraft, stockInputs } from "./part-intake-fields";
import { isPartKind, partKinds } from "./part-kinds";
import { heading } from "./presentation";

export function customDraft(data: FormData): PartDraft {
  const name = fieldValue(data, "name");
  if (!name) return { error: "Enter a part name." };
  const kind = fieldValue(data, "kind");
  if (!isPartKind(kind)) return { error: "Choose a kind of part." };
  const fit = modelCompatibility(data);
  if (!fit) return { error: "Choose at least one printer model, Any printer, or Not recorded." };
  return addition(data, { name, kind, fit, added_on: fieldValue(data, "added_on") || null });
}

const title = "Add a custom part";

interface KindChoice {
  readonly kind: PartKind | undefined;
  readonly chooseKind: (kind: PartKind) => void;
}

function kindFields({ kind, chooseKind }: KindChoice) {
  const hint = kind
    ? `${partKinds[kind].wear}. Suggested fitting position: ${partKinds[kind].position}.`
    : "The kind decides what counts as wear and suggests a position when you fit it.";
  return html`<label data-field>Kind
      <select name="kind" required aria-describedby="printers-custom-kind-hint" @change=${(event: Event) => {
        if (!(event.currentTarget instanceof HTMLSelectElement)) return;
        const selected = event.currentTarget.value;
        if (isPartKind(selected)) chooseKind(selected);
      }}>
        <option value="" selected disabled>Choose a kind</option>
        ${Object.entries(partKinds).map(([value, { label }]) => html`<option value=${value}>${label}</option>`)}
      </select>
    </label>
    <p class="printers-parts-hint" id="printers-custom-kind-hint" aria-live="polite">${hint}</p>`;
}

interface FitChoice {
  readonly fit: FitKind;
  readonly chooseFit: (kind: FitKind) => void;
  readonly models: ReadValue<PrinterModel[]> | undefined;
  readonly retryModels: () => void;
}

function fitFields({ fit, chooseFit, models, retryModels }: FitChoice) {
  const choices = models?.status === "ready" ? models.data.filter(({ id }) => id !== "other-moonraker") : [];
  return fitsFields({ kind: fit, models: choices, choose: chooseFit, empty: modelStatus(models, retryModels) });
}

function modelStatus(models: FitChoice["models"], retry: () => void) {
  if (models?.status === "ready") return html`<p class="printers-parts-muted">No printer models are available.</p>`;
  if (models?.status === "failed") {
    return html`<div class="banner" role="alert">Could not load printer models.
      <button type="button" data-action="secondary" @click=${retry}>Try again</button>
    </div>`;
  }
  return html`<p role="status">Loading printer models…</p>`;
}

interface CustomForm extends KindChoice, FitChoice {
  readonly shelves: readonly string[];
  readonly saving: boolean;
  readonly blocked: boolean;
  readonly error: string | undefined;
  readonly back: () => void;
  readonly cancel: () => void;
  readonly submit: (data: FormData) => void;
}

export function customPartForm(options: CustomForm) {
  const { shelves, saving, blocked, error, back, cancel, submit } = options;
  return html`${heading(title, { label: "Parts & supplies", go: cancel, disabled: saving })}
    <form class="printers-parts-card printers-parts-narrow" aria-label=${title} aria-busy=${saving}
      @submit=${onIntakeSubmit(submit)}>
      <p class="printers-parts-muted">For a part the catalog doesn’t have. You can link it to a catalog entry later.</p>
      <fieldset class="printers-parts-fields" ?disabled=${saving || blocked}>
        <label data-field>Name<input name="name" maxlength=${TEXT_LIMITS.name} required data-custom-part-name /></label>
        ${kindFields(options)}
        ${fitFields(options)}
        ${stockInputs(shelves)}
        <p class="printers-parts-hint">Leave purchase details empty for a part you printed or made.</p>
        <label data-field>Added on (optional)
          <input name="added_on" type="date" max=${new Date().toISOString().slice(0, 10)} />
        </label>
        <p class="printers-parts-hint">Leave blank to use the date you save the part.</p>
      </fieldset>
      ${intakeFeedback(error)}
      <div class="printers-parts-actions">
        <button type="button" data-action="secondary" ?disabled=${saving} @click=${back}>Cancel</button>
        <button type="submit" data-action="primary" ?disabled=${saving || blocked}>${saving ? "Saving…" : "Add part"}</button>
      </div>
    </form>`;
}
