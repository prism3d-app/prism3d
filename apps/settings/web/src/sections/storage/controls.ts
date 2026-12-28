import { html, type TemplateResult } from "lit";
import { card, clearKeys } from "../destination-controls";
import type { Capacity, Change, Destination, Policy, Rule, StorageSettings, Transition, Warning } from "./api";

export { card, clearKeys, field, row } from "../destination-controls";

export type Screen =
  | { kind: "overview" | "add" | "mount" | "s3" | "moves" }
  | { kind: "destination"; id: string }
  | { kind: "rename" | "rotate"; item: Destination }
  | { kind: "remove"; item: Destination; revision: string }
  | { kind: "warning"; item: Destination; capacity: Capacity; unit: Warning["kind"]; value: string }
  | { kind: "quota"; item: Destination; capacity: Capacity }
  | { kind: "default"; action: "make_default" | "suggest"; selected: string; revision: string; current: string | null }
  | { kind: "policy" | "remove-policy"; policy: Policy }
  | {
      kind: "edit";
      policy: Policy | undefined;
      draft: Rule;
      trigger: Transition["trigger"] | "none";
      initial: string;
      target: string;
    }
  | { kind: "review"; policy: Policy | undefined; draft: Rule };

export interface Problem {
  code: string;
  message: string;
  field?: string;
}

export interface View {
  readonly prefix: string;
  readonly data: StorageSettings;
  readonly busy: boolean;
  readonly open: (screen: Screen, key: string) => void;
  readonly back: () => void;
  readonly update: () => void;
  readonly check: () => void;
  readonly save: (change: Change) => void;
  readonly fail: (problem: Problem) => void;
}

export function action(view: View, title: string, next: Screen, primary = false) {
  return html`<button type="button" data-action=${primary ? "primary" : "secondary"} data-key=${next.kind}
    ?disabled=${view.busy} @click=${() => view.open(next, next.kind)}>${title}</button>`;
}

export function back(view: View, title = "Cancel") {
  return html`<button type="button" data-action="secondary" ?disabled=${view.busy} @click=${view.back}>${title}</button>`;
}

export function check(view: View, title = "Check again") {
  return html`<button type="button" data-action="secondary" ?disabled=${view.busy} @click=${view.check}>${title}</button>`;
}

export function radio(name: string, label: string, checked: boolean, select: () => void, disabled = false) {
  return html`<label class="chip settings-page-storage-option ${checked ? "on" : ""}">
    <input class="settings-page-storage-radio" type="radio" name=${name}
      .checked=${checked} ?disabled=${disabled} @change=${select} />${label}
  </label>`;
}

export function value(data: FormData, key: string) {
  return String(data.get(key) ?? "").trim();
}

type Submit = (data: FormData) => Change | Problem | undefined;

function submit(view: View, event: Event, accept: Submit) {
  event.preventDefault();
  const form = event.currentTarget;
  if (view.busy || !(form instanceof HTMLFormElement)) return;
  const data = new FormData(form);
  for (const input of form.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[required]")) {
    if (!value(data, input.name)) {
      view.fail({ code: "required", field: input.name, message: "Complete the required field." });
      return;
    }
  }
  const result = accept(data);
  if (!result) return;
  if ("code" in result) return view.fail(result);
  clearKeys(form);
  view.save(result);
}

export function editor(view: View, fields: TemplateResult, title: string, accept: Submit, disabled = false) {
  return html`<form novalidate autocomplete="off" @submit=${(event: Event) => submit(view, event, accept)}
    @input=${view.update}>
    <fieldset class="settings-page-storage-fields" ?disabled=${view.busy}>
      ${fields}
      <div class="settings-page-storage-actions">
        <button type="submit" data-key="submit" data-action="primary" ?disabled=${disabled || view.busy}>${title}</button>
        ${back(view)}
      </div>
    </fieldset>
  </form>`;
}

export function remove(view: View, name: string, change: Change) {
  return card(
    `Remove ${name}?`,
    html`
    <p>Removal cannot move or delete files. It may be blocked by a default, policy, assignment or transfer.</p>
    <div class="settings-page-storage-actions">
      ${back(view)}
      <button type="button" class="danger settings-page-storage-remove" ?disabled=${view.busy} @click=${() => view.save(change)}>Remove</button>
    </div>`,
  );
}
