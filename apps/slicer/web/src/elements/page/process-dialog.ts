import { html, nothing } from "lit";
import type { Setting as Scalar } from "../../import/settings";
import type { IntentValue } from "../../settings/intent";
import { PartDialog } from "./part-dialog-host";
import { formatValue, type ProcessField, relativeLabel, unitSuffix } from "./process-fields";
import { inherited, type ProcessTarget } from "./process-scope";

interface Edit {
  readonly item: ProcessField;
  readonly target: ProcessTarget;
  readonly source: string;
  readonly effective: IntentValue | undefined;
}

function hint({ field: { rule, binding }, help }: ProcessField) {
  if (rule.type !== "number") return help;
  const range = `${rule.min}–${rule.max}${unitSuffix(rule.unit)}`;
  const basis = binding?.relativeTo ? ` of ${relativeLabel(binding.relativeTo)}` : "";
  const whole = rule.unit === "count" ? "whole numbers " : "";
  return html`${help} Enter ${whole}${range}${basis}.${binding?.automatic !== undefined ? ` Choose Automatic instead of entering ${binding.automatic}.` : ""}`;
}

function input(item: ProcessField, value: Scalar | undefined) {
  const {
    label,
    field: { rule },
  } = item;
  if (rule.type === "boolean") {
    return html`<label><input type="checkbox" name="value" autofocus .checked=${value === true}> ${label}</label>`;
  }
  if (rule.type === "choice") {
    return html`<select aria-label=${label} class="text-field slicer-page-process-control" name="value" autofocus required>
      ${value === undefined ? html`<option disabled selected value="">Choose…</option>` : nothing}
      ${rule.choices.filter((choice) => choice !== item.field.binding?.automatic).map((choice) => html`<option .selected=${value === choice} value=${choice}>${choice}</option>`)}
    </select>`;
  }
  return html`<input type="number" name="value" class="text-field slicer-page-process-control" aria-label=${label}
    .step=${rule.unit === "count" ? "1" : "any"} min=${rule.min} max=${rule.max} required autofocus
    .value=${String(value ?? "")}>`;
}

function read(form: HTMLFormElement, item: ProcessField) {
  const { binding, rule } = item.field;
  const automatic = form.querySelector<HTMLInputElement>("[data-automatic]");
  if (automatic?.checked) return binding?.automatic;
  const control = form.querySelector<HTMLInputElement | HTMLSelectElement>('[name="value"]');
  if (!control?.validity.valid) return;
  if (control instanceof HTMLSelectElement) return control.value;
  if (rule.type === "boolean") return control.checked;
  const value = control.valueAsNumber;
  if (Number.isFinite(value) && value !== binding?.automatic) return value;
  return undefined;
}

function origin(edit: Edit) {
  const { target, item, source, effective } = edit;
  const parent = inherited(target, item);
  const from = source === "object" ? "part" : source;
  return `${from}: ${formatValue(effective)}${parent ? ` · ${parent}` : ""}`;
}

export class ProcessDialog {
  readonly #dialog: PartDialog;
  #pending = false;

  constructor(host: HTMLElement) {
    this.#dialog = new PartDialog(host, this.#cancel);
  }

  #cancel = () => {
    if (!this.#pending) this.close();
  };

  close() {
    this.#pending = false;
    this.#dialog.close();
  }

  open(edit: Edit, event: Event) {
    const { item, effective, target } = edit;
    const {
      label,
      field: { binding },
    } = item;
    const automatic = effective?.mode === "automatic";
    const toggle = (event: Event) => {
      const box = event.currentTarget;
      if (!(box instanceof HTMLInputElement)) return;
      const fields = box.form?.querySelector("fieldset");
      if (fields) fields.disabled = box.checked;
    };
    this.#dialog.show(
      label,
      html`<form class="slicer-page-plate-form" novalidate
      @submit=${(event: SubmitEvent) => {
        event.preventDefault();
        if (event.currentTarget instanceof HTMLFormElement) void this.#save(event.currentTarget, edit);
      }}>
      <h2 class="slicer-page-subtitle">${label}</h2>
      <p class="slicer-page-caption">Editing <bdi>${target.title}</bdi> · ${origin(edit)}</p>
      ${
        target.scope === "part"
          ? html`<p>Only this part changes. Other parts keep their settings.
        ${target.hasRegionOverride?.(item.field.rule.key) ? "Regions with their own values keep them." : nothing}</p>`
          : nothing
      }
      <p>${hint(item)}</p>
      ${
        binding?.automatic === undefined
          ? nothing
          : html`<label>
        <input data-automatic type="checkbox" .checked=${automatic} @change=${toggle}> Automatic</label>`
      }
      <fieldset class="slicer-page-process-input" ?disabled=${automatic}>
        ${input(item, automatic ? undefined : effective?.value)}
      </fieldset>
      <p role="alert" class="slicer-page-error" hidden></p>
      <div class="slicer-page-plate-dialog-actions">
        <button type="button" data-action="secondary" @click=${this.#cancel}>Cancel</button>
        <button type="submit" data-action="primary">Apply</button>
      </div>
    </form>`,
      event,
    );
  }

  async #save(form: HTMLFormElement, edit: Edit) {
    if (this.#pending || !form.isConnected) return;
    const value = read(form, edit.item);
    if (value === undefined) return this.#error(form, "Enter a valid value in the range shown.");
    this.#pending = true;
    form.inert = true;
    const result = await edit.target.change(edit.item.field.rule.key, value).catch(() => undefined);
    if (!form.isConnected) return;
    this.#pending = false;
    form.inert = false;
    if (result?.status === "changed") return this.close();
    const message =
      result?.reason === "invalid"
        ? "Choose a different valid value."
        : "This change can’t be applied. Check dependent settings or cancel and review again.";
    this.#error(form, message);
  }

  #error(form: HTMLFormElement, message: string) {
    const alert = form.querySelector<HTMLElement>('[role="alert"]');
    if (!alert) return;
    alert.hidden = false;
    alert.textContent = message;
    const control = form.querySelector<HTMLElement>('[data-automatic]:checked, [name="value"]');
    control?.setAttribute("aria-invalid", "true");
    control?.focus();
  }
}
