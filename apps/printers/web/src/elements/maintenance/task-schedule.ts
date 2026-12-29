import { html, nothing } from "lit";
import type { PrintHours, PrintSeconds, Task, TaskDraft } from "./api";
import { performed } from "./editor";
import { formatHours, wholePrinter } from "./print-hours";
import { INTERVAL_MIN, INTERVAL_STEP, MAX_CALENDAR_INTERVAL, MAX_HOUR_INTERVAL } from "./wire";

const units: Readonly<Record<NonNullable<TaskDraft["interval_unit"]>, string>> = {
  days: "Days",
  weeks: "Weeks",
  months: "Months",
  years: "Years",
};
const repeats = { calendar: "Calendar time", hours: "Print hours", both: "Whichever comes first" } as const;
export type RepeatMode = keyof typeof repeats;

export interface RepeatChoice {
  readonly mode: RepeatMode;
  readonly choose: (mode: RepeatMode) => void;
}

export function repeatMode(draft: TaskDraft): RepeatMode {
  if (draft.interval_hours === null) return "calendar";
  return draft.interval_unit === null ? "hours" : "both";
}

export function repeatFields(draft: TaskDraft | undefined, { mode, choose }: RepeatChoice) {
  const combined = mode === "both";
  return html`
    <fieldset class="printers-maintenance-choices">
      <legend class="printers-maintenance-hint">Repeats</legend>
      <div class="printers-maintenance-segments">
        ${(["calendar", "hours", "both"] as const).map(
          (option) => html`<label class="printers-maintenance-segment">
            <input class="printers-maintenance-segment-input" name="repeat" type="radio" value=${option}
              .checked=${mode === option} @change=${() => choose(option)}>
            ${repeats[option]}
          </label>`,
        )}
      </div>
    </fieldset>
    <div class=${combined ? "printers-maintenance-combined" : "printers-maintenance-fields"}>
      <fieldset class="printers-maintenance-fields" ?hidden=${mode === "calendar"} ?disabled=${mode === "calendar"}>
        <label class="text-field">Every (print hours)
          <input class="printers-maintenance-input" name="interval_hours" type="number" min=${INTERVAL_MIN} step=${INTERVAL_STEP}
            max=${MAX_HOUR_INTERVAL} ?required=${mode !== "calendar"} aria-label="Print hours between reminders"
            aria-describedby="maintenance-task-hours-hint" .value=${draft?.interval_hours?.toString() ?? ""}>
        </label>
      </fieldset>
      ${calendarFields(draft, mode)}
    </div>
    ${
      combined
        ? html`<p class="printers-maintenance-hint" data-repeat-note="either">
      Due when either interval is reached. Marking it done restarts both.
    </p>`
        : nothing
    }
    ${
      mode === "calendar"
        ? nothing
        : html`<p class="printers-maintenance-hint" id="maintenance-task-hours-hint">
      ${wholePrinter} Even a task for one part counts every hour this printer prints.
    </p>`
    }`;
}

function calendarFields(draft: TaskDraft | undefined, mode: RepeatMode) {
  return html`<fieldset class="printers-maintenance-interval" ?hidden=${mode === "hours"} ?disabled=${mode === "hours"}>
    <label class="text-field">${mode === "both" ? "Or every" : "Every"}
      <input class="printers-maintenance-input" name="interval_count" type="number" min=${INTERVAL_MIN} max=${MAX_CALENDAR_INTERVAL} step=${INTERVAL_STEP}
        .value=${String(draft?.interval_count ?? 1)} ?required=${mode !== "hours"}>
    </label>
    <label class="text-field">Calendar unit
      <select class="printers-maintenance-input" name="interval_unit">
        ${Object.entries(units).map(
          ([value, label]) => html`<option value=${value}
            ?selected=${value === (draft?.interval_unit ?? "months")}>${label}</option>`,
        )}
      </select>
    </label>
  </fieldset>`;
}

export function intervalLabel(task: Task) {
  const { interval_count: count, interval_unit: unit, interval_hours: hours } = task;
  const calendar = count === null || unit === null ? null : count === 1 ? unit.slice(0, -1) : `${count} ${unit}`;
  if (hours === null) return calendar === null ? "Interval unavailable" : `Every ${calendar}`;
  const print = `${hours} print ${hours === 1 ? "hour" : "hours"}`;
  return calendar === null ? `Every ${print}` : `Every ${print} or ${calendar}, whichever comes first`;
}

export function dateReminder(task: Task, today: string) {
  if (task.interval_unit === null) return nothing;
  if (!task.due_on) return "Next date unavailable";
  if (task.due_on === today) return "Due today";
  return html`${task.due_on < today ? "Due since" : "Next due"} ${performed(task.due_on)}`;
}

export function hoursReminder(task: Task, hours: PrintHours | undefined) {
  if (task.interval_hours === null) return nothing;
  const remaining = task.print_seconds_remaining;
  if (remaining === null) return missingHours(task, hours);
  const target = task.due_at_print_seconds;
  return html`<p class="printers-maintenance-hint" data-hours-reminder="counting">
    <data value=${remaining}>${remainingText(remaining)}</data>
    ${target === null ? nothing : html` · Due at <data value=${target}>${formatHours(target)}</data> print hours`}
  </p>`;
}

function remainingText(remaining: PrintSeconds) {
  if (remaining === 0) return "Print-hour interval reached";
  return remaining > 0
    ? `${formatHours(remaining)} h of printing left`
    : `${formatHours(-remaining)} h of printing overdue`;
}

function missingHours(task: Task, hours: PrintHours | undefined) {
  if (!hours || hours.seconds === null) {
    return html`<p class="printers-maintenance-hint" data-hours-reminder="no-total">
      An Admin can enter starting print hours for this printer.
    </p>`;
  }
  return html`<p class="printers-maintenance-hint" data-hours-reminder="no-baseline">
    Print hours at ${task.last_done_on === null ? "task creation" : "the last completion"} are unavailable.
    Mark this task done when you next do the work to start counting from then.
  </p>`;
}
