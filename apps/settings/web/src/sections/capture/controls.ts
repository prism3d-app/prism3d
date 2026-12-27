import { html, nothing, type TemplateResult } from "lit";
import { learnMore } from "../../../../../../shared/web/src/help/controls";
import { settingsHelp } from "../../../manifest.json";
import type { Capture, Edit, Phase } from "./api";
import type { ArchiveContext, ArchiveEditor, ArchivePicker } from "./archive-draft";
import type { AssignmentDraft, Receipt } from "./assignment";
import type { Effective } from "./channels";
import type { captureLinks } from "./device";
import type { CaptureLabels } from "./display";
import type { Choice, Draft } from "./draft";
import type { DeviceDraft, OverrideDraft } from "./overrides";
import type { Preview } from "./preview";
import type { RetentionEditor } from "./retention-editor";

export type Problem = "name" | "interval" | "invalid" | "failed";
export type ProfileEditor =
  | { kind: "edit"; draft: Draft }
  | { kind: "assign"; draft: AssignmentDraft }
  | ArchiveEditor
  | RetentionEditor;
export type Editor = { kind: "override"; draft: OverrideDraft } | ProfileEditor;
export type Screen =
  | ({ kind: "archive-targets" } & ArchiveContext)
  | ArchivePicker
  | { kind: "device"; draft: DeviceDraft }
  | { kind: "home" | "saved" | "conflict" | "unconfirmed" | "policy" }
  | { kind: "create"; name: string }
  | { kind: "applied"; receipt: Receipt }
  | Editor
  | { kind: "phase"; draft: Draft; phase: Phase }
  | { kind: "cell"; draft: Draft; choice: Choice }
  | { kind: "previewing" | "saving"; editor: Editor }
  | { kind: "review"; editor: Editor; edit: Edit; preview: Preview };

export interface View {
  readonly data: Capture;
  readonly labels: CaptureLabels;
  readonly prefix: string;
  readonly links: ReturnType<typeof captureLinks>;
  readonly problem: Problem | undefined;
  readonly show: (page: Screen, focus?: string) => void;
  readonly fail: (problem: Problem) => void;
  readonly back: () => void;
  readonly review: (editor: Editor, edit: Edit) => void;
  readonly apply: () => void;
  readonly reload: () => void;
}

export function card(title: string, body: TemplateResult, help = true) {
  return html`<section aria-label=${title} class="settings-page-card">
    <header class="settings-page-heading-row ${help ? "settings-page-capture-heading" : ""}">
      <h2 class="settings-page-card-title" tabindex="-1">${title}</h2>
      ${help ? html`<span class="settings-page-scope">Workshop</span>${learnMore(settingsHelp.capture)}` : nothing}
    </header>
    ${body}
  </section>`;
}

export function row(view: View, key: string, label: string, detail: string, open: () => void, value?: Effective) {
  const id = `${view.prefix}-${encodeURIComponent(key)}`;
  return html`<button type="button" class="settings-page-capture-row" aria-label=${label}
    data-origin=${typeof value?.origin === "object" ? "profile" : (value?.origin ?? nothing)}
    data-profile=${typeof value?.origin === "object" ? value.origin.profile : nothing}
    data-sampling=${typeof value?.sampling === "object" ? value.sampling.interval_seconds : (value?.sampling ?? nothing)}
    aria-describedby=${id} data-key=${key} @click=${open}>
    <span>${label}</span><span class="settings-page-capture-detail" id=${id}>${detail}</span>
    <span class="settings-page-capture-arrow" aria-hidden="true">›</span>
  </button>`;
}

export function action(title: string, key: string, run: () => void, primary = false, disabled = false) {
  return html`<button type="button" data-key=${key} data-action=${primary ? "primary" : "secondary"}
    ?disabled=${disabled} @click=${run}>${title}</button>`;
}

export function field(
  view: View,
  name: "name" | "interval",
  label: string,
  value: string,
  change: (value: string) => void,
) {
  const invalid = view.problem === name;
  return input(name, label, value, invalid ? `${view.prefix}-error` : null, change);
}

export function numericField(
  view: View,
  key: string,
  label: string,
  value: string,
  invalid: boolean,
  change: (value: string) => void,
) {
  return input(key, label, value, invalid ? `${view.prefix}-limit` : null, change);
}

function input(key: string, label: string, value: string, error: string | null, change: (value: string) => void) {
  return html`<label class="text-field">${label}
    <input required autocomplete="off" data-key=${key} .value=${value}
      inputmode=${key === "name" ? "text" : "numeric"}
      aria-invalid=${error ? "true" : nothing} aria-describedby=${error ?? nothing}
      @input=${(event: InputEvent) => {
        if (event.target instanceof HTMLInputElement) change(event.target.value);
      }} />
  </label>`;
}

const errors = {
  name: "Enter a profile name without control characters.",
  interval: "Enter a whole number of seconds from 1 to 4,294,967,295.",
  invalid: "Capture refused this edit. Check your choices, then review again.",
  failed: "Couldn’t preview this edit. Your draft is still here. Try reviewing again.",
};

export function problem(view: View) {
  const code = view.problem;
  return code
    ? html`<p tabindex="-1" role="alert" class="banner" data-code=${code}
    id=${`${view.prefix}-error`}>${errors[code]}</p>`
    : nothing;
}
