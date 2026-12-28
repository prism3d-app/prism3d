import { html, nothing } from "lit";
import { live } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import { learnMore } from "../../../../../../shared/web/src/help/controls";
import { settingsHelp } from "../../../manifest.json";
import { type Recipient, type Selection, TEMPLATE_BYTES, unavailable, validTemplate } from "../../settings/job-alerts";
import {
  type Configuration,
  DEFAULT_MESSAGE,
  type PrinterPower,
  validThreshold,
  WATTS,
} from "../../settings/power-alerts";
import { banner, settingsHeading } from "../../settings/view";
import { destinationChoices, recipientNames } from "./alert-cards";

export interface Draft {
  readonly printer: string;
  readonly revision: string | null;
  readonly enabled: boolean;
  readonly binding: string;
  readonly source_revision: string;
  readonly threshold: string;
  readonly destinations: readonly Selection[];
  readonly message: string;
}

export function draftFor({ id, policy }: PrinterPower): Draft {
  return {
    printer: id,
    revision: policy?.revision ?? null,
    enabled: policy?.enabled ?? false,
    binding: policy?.binding ?? "",
    source_revision: policy?.source_revision ?? "",
    threshold: policy ? String(policy.threshold) : "",
    destinations: policy?.destinations ?? [],
    message: policy?.message ?? DEFAULT_MESSAGE,
  };
}

export function heading(id: string, title = "Printer power alerts") {
  return settingsHeading(title, "Workshop", id, undefined, learnMore(settingsHelp["power-alerts"]));
}

export function meterMatches(draft: Pick<Draft, "binding" | "source_revision">, current: PrinterPower) {
  return Boolean(
    current.meter?.source_revision &&
      current.meter.binding === draft.binding &&
      current.meter.source_revision === draft.source_revision,
  );
}

export function configuration(
  draft: Draft,
  current: PrinterPower,
  list: readonly Recipient[] | undefined,
): Configuration | null {
  const threshold = Number(draft.threshold);
  if (
    !draft.enabled ||
    !meterMatches(draft, current) ||
    !draft.threshold.trim() ||
    !validThreshold(threshold) ||
    !hasDestinations(draft, list) ||
    !validTemplate(draft.message, WATTS)
  )
    return null;
  const { binding, source_revision, destinations, message } = draft;
  return { binding, source_revision, destinations, message, threshold };
}

function hasDestinations(draft: Draft, list: readonly Recipient[] | undefined) {
  return list && draft.destinations.length > 0 && unavailable(draft, list).length === 0;
}

export function preview(text: string, printer: string) {
  const label = [...printer]
    .slice(0, 128)
    .join("")
    .replace(/\p{Cc}/gu, "");
  return text.replace(WATTS, "268").replace("{printer}", () => (label.trim() ? label : "Printer"));
}

function summary(printer: PrinterPower) {
  const { policy, meter } = printer;
  if (!policy?.enabled) return meter ? "Off" : "No assigned watt meter";
  if (meter?.binding === policy.binding && meter.source_revision === null) return "Waiting for the watt meter";
  if (!meterMatches(policy, printer)) return "Paused · Review the current watt meter";
  return `Above ${policy.threshold} W · ${meter?.fresh ? meter.name : "Waiting for fresh measured watts"}`;
}

export function overview(printers: readonly PrinterPower[], saved: boolean, open: (printer: PrinterPower) => void) {
  return html`
    ${saved ? html`<p role="status">Power alert saved.</p>` : nothing}
    ${
      printers.length
        ? repeat(
            printers,
            ({ id }) => id,
            (printer) => html`<div class="printers-settings-alert-row">
        <strong>${printer.name}</strong><span class="printers-settings-note">${summary(printer)}</span>
        ${action(`Edit power alert for ${printer.name}`, () => open(printer), printer.id, false, !printer.meter && !printer.policy)}
      </div>`,
          )
        : html`<p>Add a printer and assign a watt meter before setting up an alert.</p>`
    }`;
}

export function recovery(text: string, reload: () => void) {
  return html`${banner(text)}${action("Reload power alerts", reload, "reload")}`;
}

export function action(name: string, click: () => void, key: string, primary = false, disabled = false) {
  return html`<button type="button" data-action=${primary ? "primary" : "secondary"} data-power-focus=${key}
    ?disabled=${disabled} @click=${click}>${name}</button>`;
}

export interface Editor {
  readonly id: string;
  readonly printer: PrinterPower;
  readonly draft: Draft;
  readonly list: readonly Recipient[] | undefined;
  readonly busy: boolean;
  readonly change: (patch: Partial<Draft>) => void;
}

export function editFields({ id, printer, draft, busy, change }: Editor) {
  const { meter } = printer;
  const selected = meterMatches(draft, printer);
  return html`
    <p>${printer.name} · ${meter?.name ?? "No assigned watt meter"}</p>
    <div class="printers-settings-alert-row printers-settings-power-toggle">
      <span>Power alerts</span>
      <button type="button" class="switch" role="switch" aria-label="Power alerts" aria-checked=${draft.enabled}
        ?disabled=${busy} @click=${() => change({ enabled: !draft.enabled })}></button>
    </div>
    ${draft.enabled && !selected ? meterChoice(meter, busy, change) : nothing}
    ${
      draft.enabled
        ? html`
      <label class="text-field">Above (W)
        <input type="number" min="0" .step=${"any"} .value=${live(draft.threshold)} ?disabled=${busy} data-power-focus="threshold"
          aria-describedby=${`${id}-condition`} @input=${(event: Event) => {
            if (event.target instanceof HTMLInputElement) change({ threshold: event.target.value });
          }}>
      </label>
      <p class="quiet" id=${`${id}-condition`}>Use fresh measured watts only. Unknown readings do not start or end
        an alert. A power alert cannot switch an outlet.</p>`
        : nothing
    }`;
}

function meterChoice(meter: PrinterPower["meter"], busy: boolean, change: Editor["change"]) {
  if (!meter?.source_revision)
    return banner("The watt meter is unavailable. Check the printer’s device assignment.", "no_meter");
  const { binding, source_revision } = meter;
  return action(`Select ${meter.name}`, () => change({ binding, source_revision }), "meter", false, busy);
}

export function delivery(editor: Editor, message: () => void) {
  const { id, list, busy, draft, change } = editor;
  return html`<section class="settings-page-card" aria-labelledby=${`${id}-delivery`}>
    ${settingsHeading("Delivery", undefined, `${id}-delivery`)}
    <p>Send text to selected enabled destinations. No camera or photo is required.</p>
    ${
      list
        ? destinationChoices({ id, draft, busy, choose: (destinations) => change({ destinations }) }, list)
        : html`<p>Destination choices are unavailable. Reload them before enabling the alert.</p>`
    }
    <div>${action("Edit message", message, "message-open", false, busy)}</div>
  </section>`;
}

function reviewRow(title: string, value: string) {
  return html`<div class="printers-settings-alert-row">${title}<span class="printers-settings-note">${value}</span></div>`;
}

export function review({ printer, draft, list }: Editor) {
  if (!draft.enabled) return reviewRow(printer.name, "Turn off this printer’s power alert.");
  const labels = recipientNames(list ?? []);
  return html`
    ${reviewRow(printer.name, `Above ${draft.threshold} W · ${printer.meter?.name ?? "Meter changed"}`)}
    ${reviewRow("Recipients · Text only", draft.destinations.map(({ id }) => labels.get(id) ?? id).join(", "))}
    ${reviewRow("Preview", preview(draft.message, printer.name))}
    <p class="quiet">This is an example, not a measurement or a command. Nothing was sent.</p>`;
}

export function messageField(id: string, value: string, change: (value: string) => void) {
  return html`<label class="text-field">Message
    <textarea data-power-focus="message" rows="2" .value=${live(value)} aria-describedby=${`${id}-message-rules`}
      aria-invalid=${!validTemplate(value, WATTS)} @input=${(event: Event) => {
        if (event.target instanceof HTMLTextAreaElement) change(event.target.value);
      }}></textarea>
    </label>
    <p class="quiet" id=${`${id}-message-rules`}>One line of plain text, up to ${TEMPLATE_BYTES} UTF-8 bytes.
      Include <code>{printer}</code> for the printer name and <code>{watts}</code> for measured watts, at most once each.</p>`;
}
