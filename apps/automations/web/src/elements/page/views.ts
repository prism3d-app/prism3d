import { html, nothing, type TemplateResult } from "lit";
import type { Choices, Failure, Reading, Rule } from "../../contract";

export const reasons: Record<Failure, string> = {
  Forbidden: "Admin or resource access was lost. Automation details and evidence are hidden.",
  Unregistered: "The automation service is not connected in this workshop.",
  Unavailable: "A required service is unavailable. Check again before making changes.",
  Revoked: "This automation lost access. Review permissions and select authorized inputs before enabling it again.",
  Missing: "A source, binding or destination is missing or changed. Choose a replacement explicitly.",
  Gap: "Continuity cannot be verified. Review the gap before enabling a new revision.",
  CaptureDisabled: "Recording is off. Automations cannot turn it on.",
  Insufficient: "Recording does not provide every reading. Graph averages cannot be used.",
  JournalFull: "The automation journal is full. Review unresolved deliveries before enabling again.",
  Conflict: "The automation changed or was deleted. Reopen it before editing.",
  Invalid: "Check the automation name, inputs and thresholds.",
  Limit: "The workshop automation limit has been reached.",
};

export function warning(code: Failure) {
  return html`<span role="alert" class="banner" data-error=${code}>${reasons[code]}</span>`;
}

export function action(label: string, run: () => void, primary = false, disabled = false) {
  return html`<button data-action=${primary ? "primary" : "secondary"} ?disabled=${disabled}
    @click=${run}>${label}</button>`;
}

type Content = string | TemplateResult;
export function card(title: string, body: TemplateResult, aside?: [string, string]) {
  return html`<section class="automations-page-card">
    <header class="automations-page-head"><h2 tabindex="-1" class="automations-page-title">${title}</h2>
    <span class="automations-page-badge">Admin</span></header>${body}</section>
    ${aside ? html`<aside class="automations-page-card"><h2 class="automations-page-title">${aside[0]}</h2>${aside[1]}</aside>` : nothing}`;
}

export function row(title: string, detail: Content, open?: () => void, focus = "", disabled = false) {
  const content = html`<span class="automations-page-lines"><span class="automations-page-name">${title}</span>${detail}</span>`;
  if (!open) return html`<div class="automations-page-row">${content}</div>`;
  return html`<button class="automations-page-row" data-focus=${focus} ?disabled=${disabled} @click=${open}>
    ${content}<span aria-hidden="true">›</span></button>`;
}

export const units = { Watts: "W", HumidityPercent: "%", Celsius: "°C", KilowattHours: "kWh" };
export const metrics = { Watts: "Power", HumidityPercent: "Humidity", Celsius: "Temperature", KilowattHours: "Energy" };
export const freshness =
  "Only the latest verified reading at or before the trigger counts. It must be no more than 60 seconds old then. For drying, that means the recorded session end, never a later reading.";

export function readingChoice(choices: Choices, reading: Reading) {
  return choices.readings.find(
    ({ value }) =>
      reading.binding === value.binding &&
      reading.metric === value.metric &&
      JSON.stringify(reading.resource) === JSON.stringify(value.resource),
  );
}

export function destination(choices: Choices, target: Rule["notify"]) {
  return choices.destinations.find(({ value }) => value.id === target.id && value.revision === target.revision);
}

function source(choices: Choices, trigger: Rule["trigger"]) {
  if ("Job" in trigger) return choices.jobs.find(({ value }) => value === trigger.Job.machine);
  if ("DryingCompleted" in trigger) return choices.drying.find(({ value }) => value === trigger.DryingCompleted.place);
  return readingChoice(choices, trigger.Reading);
}

export function problem(choices: Choices, rule: Rule) {
  const selected = [source(choices, rule.trigger), destination(choices, rule.notify)];
  if (rule.condition) selected.push(readingChoice(choices, rule.condition));
  for (const choice of selected) {
    if (!choice) return "Missing";
    if (choice.problem) return choice.problem;
  }
  return null;
}

export function title(trigger: Rule["trigger"]) {
  if ("DryingCompleted" in trigger) return "Drying session completed";
  if ("Job" in trigger) return `Print ${trigger.Job.outcome?.toLowerCase() ?? "ended"}`;
  return `${metrics[trigger.Reading.metric]} reading`;
}

export function when(choices: Choices, trigger: Rule["trigger"]) {
  const label = source(choices, trigger)?.label ?? "Unavailable source";
  if (!("Reading" in trigger) || !trigger.Reading.threshold) return `${label} · ${title(trigger)}`;
  const { above, sustained } = trigger.Reading.threshold;
  return `${label} · Above ${above} ${units[trigger.Reading.metric]} for ${(sustained.secs + sustained.nanos / 1e9) / 60} minutes`;
}

export function condition(choices: Choices, test: Rule["condition"]) {
  if (!test) return "None";
  return `${readingChoice(choices, test)?.label ?? "Unavailable reading"} · Above ${test.above} ${units[test.metric]}`;
}

export function summary(choices: Choices, rule: Rule) {
  return html`${row("When", when(choices, rule.trigger))}
    ${row("Condition", condition(choices, rule.condition))}
    ${rule.condition ? html`<p>${freshness}</p>` : nothing}
    ${row("Notify", destination(choices, rule.notify)?.label ?? "Unavailable destination")}`;
}
