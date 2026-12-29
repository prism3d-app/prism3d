import { html, nothing } from "lit";
import type { HoursDraft, Printer, PrintHours, PrintSeconds } from "./api";
import { saveActions, submit } from "./editor";

const SECONDS_PER_HOUR = 3_600;
const MAX_MANUAL_HOURS = Math.floor(Number.MAX_SAFE_INTEGER / SECONDS_PER_HOUR);
const hoursFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const readTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const sourceLabels: Readonly<Record<PrintHours["source"], string>> = {
  reported: "From the printer",
  manual: "Entered by an Admin",
  observed: "Printing counted by Prism3D",
  unavailable: "No print hours available yet",
};

export const wholePrinter = "Print hours count the whole printer, not one part.";
const missingHours = "Hours may be missing for prints made while Prism3D wasn’t watching.";

export function formatHours(seconds: PrintSeconds) {
  const hours = seconds / SECONDS_PER_HOUR;
  return hours > 0 && hours < 0.1 ? `<${hoursFormat.format(0.1)}` : hoursFormat.format(hours);
}

function lastRead(at: string | null) {
  return at === null
    ? "Read time unavailable"
    : html`Last read <time datetime=${at}>${readTime.format(new Date(at))}</time>`;
}

function hoursValue(seconds: PrintSeconds) {
  return html`<data value=${seconds / SECONDS_PER_HOUR}>${formatHours(seconds)} h</data>`;
}

interface HoursCardActions {
  readonly admin: boolean;
  readonly busy: boolean;
  readonly edit: () => void;
  readonly enteredBy: string | undefined;
}

export function printHoursCard(printer: Printer, { admin, busy, edit, enteredBy }: HoursCardActions) {
  const hours = printer.print_hours;
  return html`<section class="printers-maintenance-card printers-maintenance-hours" aria-label="Print hours"
    data-hours-source=${hours.source}>
    <h2 class="printers-maintenance-title">Print hours</h2>
    ${hours.seconds === null ? nothing : html`<p class="printers-maintenance-title">${hoursValue(hours.seconds)}</p>`}
    <p class="printers-maintenance-muted">
      ${hoursSource(hours, enteredBy)}
    </p>
    ${
      hours.source === "reported"
        ? html`<p class="printers-maintenance-hint">
      Prism3D reads this total without sending a printer command.
      ${hours.resettable ? html`<span data-hours-note="resettable">The printer’s number can reset.</span>` : nothing}
    </p>`
        : nothing
    }
    ${
      hours.partial || hours.source === "observed"
        ? html`<p class="printers-maintenance-hint" data-hours-note="partial">
      This is not a complete lifetime total.
    </p>`
        : nothing
    }
    <p class="printers-maintenance-hint">${wholePrinter}</p>
    <p class="printers-maintenance-hint">${missingHours}</p>
    ${
      admin
        ? html`<div class="printers-maintenance-actions">
            ${adminBadge()}
            <button type="button" data-action="secondary" data-maintenance-hours-edit ?disabled=${busy}
              @click=${edit}>${hours.seconds === null ? "Enter hours" : "Correct"}</button>
          </div>`
        : nothing
    }
  </section>`;
}

function hoursSource(hours: PrintHours, enteredBy: string | undefined) {
  if (hours.source === "reported") return html`${sourceLabels.reported} · ${lastRead(hours.reported_at)}`;
  if (hours.source !== "manual") return sourceLabels[hours.source];
  return html`
    ${enteredBy ? `Entered by ${enteredBy}` : sourceLabels.manual}
    ${hours.baseline_at === null ? nothing : html` · <time datetime=${hours.baseline_at}>${readTime.format(new Date(hours.baseline_at))}</time>`}
    ${hours.baseline_seconds === null ? nothing : html` · Starting number: ${hoursValue(hours.baseline_seconds)}`}
    <br>Includes printing Prism3D counted since.
  `;
}

interface HoursActions {
  readonly busy: boolean;
  readonly choose: (source: HoursDraft["source"]) => void;
  readonly cancel: () => void;
  readonly save: (draft: HoursDraft) => void;
}

export function initialHoursSource(hours: PrintHours): HoursDraft["source"] {
  return hours.source === "reported" && hours.reported_seconds !== null ? "reported" : "manual";
}

export function printHoursForm(printer: Printer, source: HoursDraft["source"], actions: HoursActions) {
  const hours = printer.print_hours;
  const reported = hours.reported_seconds;
  // A report may appear or become unavailable while the form is open.
  const choice = reported === null ? "manual" : source;
  const title = `Print hours for ${printer.name}`;
  return html`<form class="printers-maintenance-card printers-maintenance-form" aria-label=${title}
    @submit=${submit((form) => saveHours(form, choice, actions.save))}>
    <h2 class="printers-maintenance-title" tabindex="-1">${title}</h2>
    <p class="printers-maintenance-muted">
      ${
        reported === null
          ? "No total is available from the printer. Enter starting hours and Prism3D adds any print time it can verify."
          : html`The printer reports ${hoursValue(reported)} · ${lastRead(hours.reported_at)}.`
      }
    </p>
    <div class="printers-maintenance-actions">
      ${adminBadge()}
      <p class="printers-maintenance-hint">Only Admins can enter or correct print hours.</p>
    </div>
    <fieldset class="printers-maintenance-fields" ?disabled=${actions.busy}>
      ${reported === null ? nothing : sourceChoices(choice, actions.choose)}
      ${manualHours(hours, choice)}
      <p class="printers-maintenance-hint">${missingHours} Saving hours works even while the printer is offline.</p>
      <p class="printers-maintenance-hint">${wholePrinter} Changing the total moves the displayed target without changing how much print time is left.</p>
      ${saveActions("Save print hours", actions.cancel)}
    </fieldset>
  </form>`;
}

function adminBadge() {
  return html`<span class="printers-maintenance-tally">Admin</span>`;
}

function sourceChoices(source: HoursDraft["source"], choose: HoursActions["choose"]) {
  const choices = { reported: "Use the printer’s number", manual: "Use my number" } as const;
  return html`<div role="group" aria-label="Print hours source" class="printers-maintenance-source">
    ${(["reported", "manual"] as const).map(
      (option) => html`<label class="printers-maintenance-radio">
        <input name="hours_source" type="radio" value=${option} .checked=${source === option}
          @change=${() => choose(option)}>${choices[option]}
      </label>`,
    )}
  </div>`;
}

function manualHours(hours: PrintHours, source: HoursDraft["source"]) {
  const saved = hours.source === "manual" ? hours.seconds : null;
  return html`<fieldset class="printers-maintenance-fields" ?hidden=${source !== "manual"} ?disabled=${source !== "manual"}>
    <div class="text-field">
      <label for="maintenance-print-hours">Print hours so far</label>
      <input class="printers-maintenance-input" id="maintenance-print-hours" name="hours" type="number"
        min="0" max=${MAX_MANUAL_HOURS} .step=${"any"} ?required=${source === "manual"} aria-describedby="maintenance-print-hours-hint"
        .defaultValue=${saved === null ? "" : String(saved / SECONDS_PER_HOUR)}>
      <p class="printers-maintenance-hint" id="maintenance-print-hours-hint">
        Use your number if the printer’s total was reset, for example after a mainboard swap.
        Prism3D keeps your number and adds the hours it sees printed after that.
      </p>
    </div>
  </fieldset>`;
}

function saveHours(form: HTMLFormElement, source: HoursDraft["source"], save: HoursActions["save"]) {
  if (source === "reported") {
    save({ source });
    return;
  }
  const input = form.elements.namedItem("hours");
  if (!(input instanceof HTMLInputElement)) return;
  const seconds = Math.round(input.valueAsNumber * SECONDS_PER_HOUR);
  if (input.checkValidity() && Number.isSafeInteger(seconds) && seconds >= 0) save({ source, seconds });
}
