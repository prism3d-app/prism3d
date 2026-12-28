import { html, nothing } from "lit";
import type { Choices, Draft, Entry, JobResult, Reading, Rule } from "../../contract";
import {
  action,
  card,
  condition,
  destination,
  metrics,
  problem,
  reasons,
  row,
  summary,
  title,
  units,
  warning,
  when,
} from "./views";

type Picker = "condition" | "notify" | "trigger";
type Stage = Picker | "form" | "review";

export interface Editor {
  readonly id: string;
  readonly expected: string | null;
  readonly name: string;
  readonly trigger: Rule["trigger"];
  readonly notify: Rule["notify"] | null;
  readonly condition: Rule["condition"];
  readonly stage: Stage;
}

type Update = (next: Editor, focus?: Picker) => void;

export function edit(entry: Entry): Editor {
  const { rule, id, revision } = entry.status;
  return {
    trigger: rule.trigger,
    condition: rule.condition,
    notify: rule.notify,
    id,
    expected: revision,
    name: entry.name || title(rule.trigger),
    stage: "form",
  };
}

function options<T>(
  items: { label: string; value: T; problem: Entry["status"]["problem"] }[],
  purpose: string,
  pick: (value: T) => void,
) {
  return items.map(({ label, value, problem }) =>
    row(label, problem ? reasons[problem] : purpose, () => pick(value), "", problem !== null),
  );
}

export function triggers(choices: Choices, choose: (trigger: Rule["trigger"]) => void, cancel: () => void) {
  return card(
    "Choose a trigger",
    html`
    <p>Choose from installed apps and verified readings.</p>
    ${options(choices.drying, "Drying session completed", (place) => choose({ DryingCompleted: { place } }))}
    ${options(choices.jobs, "Print ended", (machine) => choose({ Job: { machine, outcome: "Finished" } }))}
    ${choices.readings.map((item) =>
      options([item], `${metrics[item.value.metric]} above a threshold`, (value) =>
        choose({ Reading: { ...value, threshold: { above: 50, sustained: { secs: 300, nanos: 0 } } } }),
      ),
    )}
    ${!choices.drying.length && !choices.jobs.length && !choices.readings.length ? warning("Missing") : nothing}
    ${action("Cancel", cancel)}`,
    ["Allowed actions", "Notify one configured destination. No scripts, arbitrary addresses or equipment commands."],
  );
}

function picker(choices: Choices, editor: Editor, stage: Picker, update: Update) {
  const finish = (changes: Partial<Editor>) => update({ ...editor, ...changes, stage: "form" }, stage);
  const cancel = () => finish({});
  if (stage === "trigger") return triggers(choices, (trigger) => finish({ trigger }), cancel);
  const context = html`<p>${editor.expected ? "Editing" : "Creating"} “${editor.name}”</p>`;
  if (stage === "notify")
    return card(
      "Notify",
      html`${context}
    ${options(choices.destinations, "Configured destination", (notify) => finish({ notify }))}
    ${!choices.destinations.length ? warning("Missing") : nothing}${action("Cancel", cancel)}`,
    );
  const trigger = editor.trigger;
  const readings = choices.readings.filter(
    ({ value }) => !("Reading" in trigger && trigger.Reading.binding === value.binding),
  );
  return card(
    "Optional condition",
    html`${context}
    <p>Current: ${condition(choices, editor.condition)}</p>
    ${options(readings, "Use a threshold at the time of the event", (reading) =>
      finish({ condition: { ...reading, above: 30 } }),
    )}
    <p>A missing or stale input cannot satisfy a condition.</p>
    <div class="automations-page-actions">${action("No condition", () => finish({ condition: null }), true)}
    ${action("Cancel", cancel)}</div>`,
  );
}

function numberField(label: string, value: number, set: (value: number) => void, humidity = false) {
  return html`<label class="text-field">${label}
    <input type="number" .step=${"any"} required min=${humidity ? 0 : nothing} max=${humidity ? 100 : nothing}
      .value=${Number.isFinite(value) ? String(value) : ""}
      @input=${(event: InputEvent) => {
        if (event.target instanceof HTMLInputElement) set(event.target.valueAsNumber);
      }} /></label>${humidity && !inRange(value) ? html`<p role="alert" data-error="HumidityRange">Enter a humidity from 0 to 100%.</p>` : nothing}`;
}

function thresholdField(reading: Reading, above: number, set: (value: number) => void) {
  return numberField(`Above (${units[reading.metric]})`, above, set, reading.metric === "HumidityPercent");
}

function inRange(percent: number) {
  return percent >= 0 && percent <= 100;
}

function validAbove(reading: Reading, above: number) {
  return Number.isFinite(above) && (reading.metric !== "HumidityPercent" || inRange(above));
}

const outcomes: JobResult[] = ["Finished", "Stopped", "Failed"];
function triggerFields(trigger: Rule["trigger"], change: (next: Rule["trigger"]) => void) {
  if ("Job" in trigger) {
    return html`<label class="text-field">Print outcome<select @change=${(event: Event) => {
      if (event.target instanceof HTMLSelectElement) {
        change({ Job: { ...trigger.Job, outcome: outcomes[event.target.selectedIndex - 1] ?? null } });
      }
    }}><option>Any</option>${outcomes.map(
      (outcome) => html`<option ?selected=${trigger.Job.outcome === outcome}>${outcome}</option>`,
    )}</select></label>`;
  }
  if (!("Reading" in trigger) || !trigger.Reading.threshold) return nothing;
  const reading = trigger.Reading;
  const threshold = trigger.Reading.threshold;
  const { secs, nanos } = threshold.sustained;
  return html`${thresholdField(reading, threshold.above, (above) =>
    change({ Reading: { ...reading, threshold: { ...threshold, above } } }),
  )}
    ${numberField("For at least (minutes)", (secs + nanos / 1e9) / 60, (minutes) =>
      change({ Reading: { ...reading, threshold: { ...threshold, sustained: duration(minutes) } } }),
    )}`;
}

function duration(minutes: number) {
  // The owner's one-day maximum fits exactly in safe integer nanoseconds.
  const total = Math.round(minutes * 60 * 1e9);
  return { secs: Math.floor(total / 1e9), nanos: total % 1e9 };
}

function validDuration({ secs, nanos }: ReturnType<typeof duration>) {
  const total = secs * 1e9 + nanos;
  return Number.isSafeInteger(total) && total >= 0 && total <= 24 * 60 * 60 * 1e9;
}

function valid(editor: Editor) {
  if (!editor.name.trim() || !editor.notify) return false;
  const { trigger, condition } = editor;
  if (condition && !validAbove(condition, condition.above)) return false;
  if (!("Reading" in trigger)) return true;
  if (condition?.binding === trigger.Reading.binding) return false;
  return validThreshold(trigger.Reading);
}

function validThreshold(
  reading: Reading & { threshold: { above: number; sustained: ReturnType<typeof duration> } | null },
) {
  const { threshold } = reading;
  return !threshold || (validAbove(reading, threshold.above) && validDuration(threshold.sustained));
}

function notifyLabel(choices: Choices, notify: Editor["notify"]) {
  return notify ? (destination(choices, notify)?.label ?? "Unavailable") : "Choose a destination";
}

export function form(
  choices: Choices,
  editor: Editor,
  update: Update,
  validate: (draft: Draft) => void,
  close: () => void,
) {
  const { id, expected, name, trigger, notify, condition: test, stage } = editor;
  if (stage !== "form" && stage !== "review") return picker(choices, editor, stage, update);
  const rule: Rule | null = notify && { trigger, notify, condition: test, mode: "Disabled" };
  const issue = rule && problem(choices, rule);
  if (stage !== "review" || !rule) return fields(choices, editor, update, close, issue);
  return card(
    "Review automation",
    html`
    <p>${name}</p>${summary(choices, rule)}${issue ? warning(issue) : nothing}
    <div class="automations-page-actions">
      ${action("Validate", () => validate({ id, expected, name, rule }), true, !!issue)}
      ${action("Edit", () => update({ ...editor, stage: "form" }))}
    </div>`,
  );
}

function fields(
  choices: Choices,
  editor: Editor,
  update: Update,
  close: () => void,
  issue: Entry["status"]["problem"],
) {
  const { expected, name, trigger, notify, condition: test } = editor;
  const open = (stage: Stage) => update({ ...editor, stage });
  return card(
    expected ? "Edit automation" : "New automation",
    html`
    <label class="text-field">Automation name<input required maxlength="80" .value=${name}
      @input=${(event: InputEvent) => {
        if (event.target instanceof HTMLInputElement) update({ ...editor, name: event.target.value });
      }} /></label>
    ${row("When", when(choices, trigger), () => open("trigger"), "trigger")}
    ${triggerFields(trigger, (next) => update({ ...editor, trigger: next }))}
    ${row("Condition", condition(choices, test), () => open("condition"), "condition")}
    ${test ? thresholdField(test, test.above, (above) => update({ ...editor, condition: { ...test, above } })) : nothing}
    ${row("Notify", notifyLabel(choices, notify), () => open("notify"), "notify")}
    ${issue ? warning(issue) : nothing}
    <div class="automations-page-actions">
      ${action(expected ? "Review changes" : "Review automation", () => open("review"), true, !valid(editor) || !!issue)}
      ${action("Cancel", close)}
    </div>`,
    "Reading" in trigger
      ? ["Continuous evidence", "An outage breaks the interval. A timer alone never proves that a reading stayed high."]
      : undefined,
  );
}
