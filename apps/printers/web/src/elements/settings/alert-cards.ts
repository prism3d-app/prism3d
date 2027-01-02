import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { learnMore } from "../../../../../../shared/web/src/help/controls";
import { settingsHelp } from "../../../manifest.json";
import {
  events,
  exact,
  type JobAlerts,
  MAX_RECIPIENTS,
  type PrintEvent,
  type Recipient,
  type Selection,
  selectable,
  selectDestinations,
  TEMPLATE_BYTES,
  unavailable,
  validTemplate,
} from "../../settings/job-alerts";
import { banner, settingsHeading } from "../../settings/view";
import { fixedEventToggles } from "./alert-events";
import { cameraAccess, type ProgressPanel, photoChoices, progressEditor, progressPanel } from "./alert-progress";

interface Template {
  readonly kind: "template";
  readonly from: "events" | "templates";
  readonly event: PrintEvent;
  readonly value: string;
  readonly step: "edit" | "preview";
}

export type Panel = "overview" | "events" | "templates" | Template | ProgressPanel;

interface Editor {
  readonly id: string;
  readonly draft: JobAlerts;
  readonly panel: Panel;
  readonly busy: boolean;
  readonly open: (panel: Panel, focus?: string) => void;
  readonly edit: (policy: JobAlerts) => void;
}

const samples = {
  started: "{printer} started printing.",
  failed: "{printer} stopped before finishing.",
  finished: "{printer} finished printing.",
};

export function heading(panel: string, id: string, hint?: string) {
  return settingsHeading(panel, "Workshop", id, hint, learnMore(settingsHelp["printer-alerts"]));
}

function option(editor: Editor, target: Panel, name: string, hint: string, disabled = false) {
  const key = typeof target === "string" ? target : target.kind === "template" ? target.event : "progress";
  return html`<button type="button" class="printers-settings-option printers-settings-alert-option"
    aria-label=${name} aria-describedby=${`${editor.id}-${key}`} data-alert-focus=${key}
    ?disabled=${editor.busy || disabled} @click=${() => editor.open(target)}>
    <span>${name}</span><span class="printers-settings-note" id=${`${editor.id}-${key}`}>${hint}</span>
    <span class="printers-settings-arrow" aria-hidden="true">›</span>
  </button>`;
}

function eventRow(editor: Editor, event: PrintEvent, from: Template["from"]) {
  const { draft, busy, edit } = editor;
  const value = draft[event];
  const off = value === null;
  const hint = off ? "Off in Print events" : value.replace("{printer}", "Atlas");
  const target: Template = { kind: "template", event, value: value ?? samples[event], from, step: "edit" };
  const button = option(editor, target, `Print ${event}`, hint, off);
  if (from === "templates") return button;
  return html`<div class="printers-settings-event">
    <label class="checkbox printers-settings-opt-in">
      <input type="checkbox" ?disabled=${busy} .checked=${!off} aria-label=${`Print ${event}`}
        @change=${() => edit({ ...draft, [event]: off ? samples[event] : null })}>
    </label>
    ${button}
  </div>`;
}

function template(editor: Editor, panel: Template) {
  const { busy, open, id } = editor;
  const { event, value, from } = panel;
  if (panel.step === "preview") {
    return html`
      ${heading("Preview only", id, `Print ${event} · Sample printer: Atlas`)}
      <p>${value.replace("{printer}", "Atlas")}</p>
      <p class="quiet">Nothing was sent. Use Save alerts to save the draft for future events.</p>
      <div class="printers-settings-alert-actions">
        <button type="button" data-action="primary" ?disabled=${busy} @click=${() => {
          editor.edit({ ...editor.draft, [event]: value });
          open("overview", "templates");
        }}>Apply to draft</button>
        <button type="button" data-action="secondary" @click=${() => open({ ...panel, step: "edit" }, "message")}>Edit</button>
      </div>`;
  }
  const invalid = !validTemplate(value);
  return html`
    ${heading(`Print ${event}`, id)}
    <label class="text-field">Message
      <textarea rows="2" data-alert-focus="message" .value=${value} ?disabled=${busy}
        aria-invalid=${invalid ? "true" : "false"} aria-describedby=${`${id}-rules`}
        @input=${(e: Event) => {
          if (e.currentTarget instanceof HTMLTextAreaElement) open({ ...panel, value: e.currentTarget.value }, "");
        }}></textarea>
    </label>
    <p class="quiet" id=${`${id}-rules`}>Use one nonblank line of plain text, up to ${TEMPLATE_BYTES} UTF-8 bytes.
      No control characters. You can include <code>{printer}</code> once for the printer name. No other braces are allowed.</p>
    ${invalid ? banner("Check the template rules before previewing.", "invalid_template") : nothing}
    <div class="printers-settings-alert-actions">
      <button type="button" data-action="primary" ?disabled=${busy || invalid}
        @click=${() => open({ ...panel, step: "preview" })}>Preview</button>
      <button type="button" data-action="secondary" @click=${() => open(from, event)}>Cancel</button>
    </div>`;
}

export function alertPanel(editor: Editor) {
  const { draft, panel, id } = editor;
  const enabled: string[] = events.filter((event) => draft[event] !== null);
  if (draft.plate_check_enabled) enabled.push("possible plate obstruction");
  if (typeof panel !== "string") {
    if (panel.kind === "template") return template(editor, panel);
    return progressPanel(panel, {
      id,
      busy: editor.busy,
      update: editor.open,
      apply: (thresholds) => {
        editor.edit({ ...draft, progress: { ...draft.progress, ...thresholds } });
        editor.open("overview", "progress");
      },
      cancel: () => editor.open("overview", "progress"),
    });
  }
  if (panel === "overview") {
    return html`
      ${heading("Printer alerts", id, "Choose which print events go to enabled destinations. No printer command is sent.")}
      ${option(editor, "events", "Print events", enabled.length ? `On: ${enabled.join(", ")}` : "Started, failed and finished are off")}
      ${option(editor, "templates", "Message templates", "Review text before saving")}
      ${option(editor, progressEditor(draft.progress), "Progress and photos", "Review progress thresholds")}`;
  }
  return html`
    ${
      panel === "events"
        ? heading(
            "Print events",
            id,
            "Select events to send to all chosen destinations. Turning one off removes its message when you save.",
          )
        : heading(
            "Message templates",
            id,
            "Choose an event to edit. Turn events on in Print events. Sample text is never sent from this screen.",
          )
    }
    ${events.map((event) => eventRow(editor, event, panel))}
    ${panel === "events" ? fixedEventToggles(editor) : nothing}
    <div><button type="button" data-action="secondary" @click=${() => editor.open("overview", panel)}>Back</button></div>`;
}

function availability(row: Recipient) {
  if (row.needs_relink) return "Needs relinking";
  return row.enabled ? "Enabled" : "Disabled";
}

interface DestinationEditor {
  readonly id: string;
  readonly draft: Pick<JobAlerts, "destinations">;
  readonly busy: boolean;
  readonly choose: (destinations: readonly Selection[]) => void;
}

function choice(editor: DestinationEditor, row: Recipient, name: string) {
  const { draft, choose, busy, id } = editor;
  const { selected, blocked } = choiceState(draft, row);
  const hint = `${id}-${row.id}`;
  function toggle() {
    const destinations = selected
      ? draft.destinations.filter((item) => !exact(item, row))
      : [...draft.destinations, { id: row.id, revision: row.revision }];
    choose(destinations);
  }
  return html`<label class="checkbox printers-settings-alert-row">
    <input type="checkbox" aria-label=${name} aria-describedby=${hint}
      ?disabled=${busy || blocked} .checked=${selected} @change=${toggle}>
    <span>${name}<span class="printers-settings-note" id=${hint}>
      ${row.provider === "ntfy" ? "ntfy" : "Home Assistant"} · ${availability(row)}
    </span></span>
  </label>`;
}

function choiceState(draft: Pick<JobAlerts, "destinations">, row: Recipient) {
  const previous = draft.destinations.find((item) => item.id === row.id);
  const selected = !!previous && exact(previous, row) && selectable(row);
  const full = draft.destinations.length >= MAX_RECIPIENTS;
  return { selected, blocked: !selected && (!!previous || full || !selectable(row)) };
}

// Host allows duplicate labels. Disambiguate both the choices and stale selections.
export function recipientNames(list: readonly Recipient[]) {
  const counts = new Map<string, number>();
  for (const { name } of list) counts.set(name, (counts.get(name) ?? 0) + 1);
  return new Map(list.map(({ name, id }) => [id, counts.get(name) === 1 ? name : `${name} (${id})`]));
}

function remove(editor: DestinationEditor, item: Selection, name: string) {
  return html`<button type="button" data-action="secondary" ?disabled=${editor.busy}
    @click=${() =>
      editor.choose(editor.draft.destinations.filter((row) => !exact(item, row)))}>Deselect ${name}</button>`;
}

export function destinationChoices(editor: DestinationEditor, list: readonly Recipient[]) {
  const stale = unavailable(editor.draft, list);
  const labels = recipientNames(list);
  return html`
    ${stale.length ? banner("Some selections changed or are no longer available. Deselect them before saving. Choose any replacements yourself.", "unavailable_recipient") : nothing}
    ${stale.map((item) => remove(editor, item, labels.get(item.id) ?? item.id))}
    ${repeat(
      list,
      (row) => row.id,
      (row) => choice(editor, row, labels.get(row.id) ?? row.name),
    )}`;
}

export function companion(editor: Editor, list: readonly Recipient[], manage: string | undefined) {
  const { draft, id } = editor;
  if (typeof editor.panel !== "string" && editor.panel.kind === "progress") return cameraAccess();
  if (editor.panel === "templates" || typeof editor.panel !== "string") {
    return html`<section class="settings-page-card" aria-label="Safe content">
      ${settingsHeading("Safe content")}
      <p class="quiet">Do not include credentials, private file names or paths. These templates do not change Storage or rule messages.</p>
    </section>`;
  }
  return html`<section class="settings-page-card" aria-labelledby=${`${id}-destinations`}>
    ${settingsHeading("Destinations", undefined, `${id}-destinations`)}
    <p class="quiet">${draft.destinations.length} of ${MAX_RECIPIENTS} selected.
      ${list.some(selectable) ? "Select a destination to receive alerts." : "No enabled destinations are available."}</p>
    ${destinationChoices({ ...editor, choose: (destinations) => editor.edit(selectDestinations(draft, destinations)) }, list)}
    ${photoChoices(editor, list, recipientNames(list))}
    ${manage ? html`<div><a class="link link-row" href=${manage}>Manage destinations</a></div>` : nothing}
  </section>`;
}
