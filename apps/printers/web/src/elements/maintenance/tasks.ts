import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { Entry, Log, Printer, Task } from "./api";
import { performed } from "./editor";
import { partUseText } from "./part-use";
import { hasRange, intervalChoice, recommendationSummary, sourceLink } from "./recommendations";
import { dateReminder, hoursReminder, intervalLabel } from "./task-schedule";

export interface TaskActions {
  readonly href: (printer: Printer) => string;
  readonly admin: boolean;
  readonly busy: boolean;
  readonly receipt: (task: Task) => Entry | undefined;
  readonly add: () => void;
  readonly edit: (task: Task) => void;
  readonly complete: (task: Task) => void;
  readonly undo: (entry: Entry) => void;
  readonly details: (entry: Entry) => void;
  readonly author: (entry: Entry) => string;
}

function actionButtons(task: Task, state: ReturnType<typeof taskState>, actions: TaskActions) {
  const entry = actions.receipt(task);
  return html`<div class="printers-maintenance-actions">
    ${task.recommendation ? sourceLink(task.recommendation) : nothing}
    ${entry ? completionActions(entry, actions) : nothing}
    ${
      active(state) && (!entry || state === "due")
        ? html`
      <button type="button" data-action="secondary" class="printers-maintenance-row-action"
        ?disabled=${actions.busy} @click=${() => actions.complete(task)}>Mark done</button>`
        : nothing
    }
    ${actions.admin ? editButton(task, actions) : nothing}
  </div>`;
}

function editButton(task: Task, { busy, edit }: TaskActions) {
  const range = task.recommendation && hasRange(task.recommendation);
  const label = range ? "Change interval" : "Edit task";
  return html`<button type="button" data-action=${range ? "secondary" : "text"}
    aria-label=${`${label}: ${task.work}${task.part ? ` · ${task.part}` : ""}`}
    ?disabled=${busy} @click=${() => edit(task)}>${range ? label : "Edit"}</button>`;
}

function completionActions(entry: Entry, actions: Pick<TaskActions, "busy" | "details" | "undo">) {
  return html`
    <button type="button" data-action="text" ?disabled=${actions.busy} @click=${() => actions.undo(entry)}>Undo</button>
    <button type="button" data-action="secondary" data-maintenance-completion=${entry.id} ?disabled=${actions.busy}
      @click=${() => actions.details(entry)}>${entry.part_used ? "Change details" : "Add details"}</button>`;
}

function taskState(task: Task) {
  if (task.recommendation?.paused) return "paused";
  return !task.enabled ? "off" : task.is_due ? "due" : "scheduled";
}

function active(state: ReturnType<typeof taskState>) {
  return state === "due" || state === "scheduled";
}

function taskRow(task: Task, today: string, printer: Printer | undefined, actions: TaskActions, linked: boolean) {
  const receipt = actions.receipt(task);
  const state = taskState(task);
  return html`<li>
    <article aria-label=${task.work} class="printers-maintenance-entry" data-task-state=${state}
      data-task-recommendation=${intervalChoice(task.recommendation)}>
      <div class="printers-maintenance-caption">
        <h3 class="printers-maintenance-work">${task.work}${task.part ? ` · ${task.part}` : ""}</h3>
        ${taskSummary(task, today, receipt, state)}
        ${task.recommendation ? recommendationSummary(task.recommendation) : nothing}
        ${active(state) ? hoursReminder(task, printer?.print_hours) : nothing}
        ${active(state) ? creationBaseline(task) : nothing}
        ${linked && printer ? html`<a class="link link-row" href=${actions.href(printer)}>${printer.name}</a>` : nothing}
      </div>
      ${actionButtons(task, state, actions)}
    </article>
  </li>`;
}

function creationBaseline(task: Task) {
  const hasCountdown = task.interval_unit !== null || (task.recommendation && task.print_seconds_remaining !== null);
  if (task.last_done_on !== null || !hasCountdown) return nothing;
  return html`<p class="printers-maintenance-hint" data-reminder-baseline="created">
    Counting from ${performed(task.created_on)}, when this task was added.</p>`;
}

function taskSummary(task: Task, today: string, receipt: Entry | undefined, state: ReturnType<typeof taskState>) {
  const reminder =
    state === "paused" ? "Recommendations paused" : state === "off" ? "Turned off" : dateReminder(task, today);
  return html`<p class="printers-maintenance-muted">
    ${receipt ? html`Done ${performed(receipt.performed_on)} · ` : nothing}
    ${reminder !== nothing ? html`${reminder} · ` : nothing}${intervalLabel(task)}
    ${receipt?.part_used ? ` · ${partUseText(receipt.part_used)}` : nothing}
  </p>`;
}

function byReminder(first: Task, second: Task) {
  const order = { due: 0, scheduled: 1, off: 2, paused: 2 } as const;
  return (
    order[taskState(first)] - order[taskState(second)] ||
    byTrigger(first, second) ||
    first.work.localeCompare(second.work) ||
    first.id.localeCompare(second.id)
  );
}

function byTrigger(first: Task, second: Task) {
  const date = first.due_on;
  const nextDate = second.due_on;
  if (date !== nextDate) return date === null ? 1 : nextDate === null ? -1 : date.localeCompare(nextDate);
  if (date !== null) return 0;
  return (
    (first.print_seconds_remaining ?? Number.MAX_SAFE_INTEGER) -
    (second.print_seconds_remaining ?? Number.MAX_SAFE_INTEGER)
  );
}

function rows(tasks: readonly Task[], log: Log, actions: TaskActions, printer?: Printer) {
  const printers = new Map(log.printers.map((printer) => [printer.id, printer]));
  return html`<ul class="printers-maintenance-entries">${repeat(
    tasks,
    (task) => task.id,
    (task) => taskRow(task, log.today, printer ?? printers.get(task.printer_id), actions, !printer),
  )}</ul>`;
}

export function dueSections(log: Log, actions: TaskActions) {
  const reminders = log.tasks.filter((task) => active(taskState(task))).sort(byReminder);
  const due = reminders.filter((task) => task.is_due);
  const upcoming = reminders.filter((task) => !task.is_due);
  return html`
    <section class="printers-maintenance-card" aria-label="Due">
      <header class="printers-maintenance-heading">
        <h2 class="printers-maintenance-title">Due</h2>
        ${due.length ? html`<span class="printers-maintenance-tally">${due.length}</span>` : nothing}
      </header>
      ${due.length ? rows(due, log, actions) : html`<p class="printers-maintenance-muted">No tasks are due.</p>`}
    </section>
    <section class="printers-maintenance-card" aria-label="Coming up">
      <h2 class="printers-maintenance-title">Coming up</h2>
      ${upcoming.length ? rows(upcoming, log, actions) : html`<p class="printers-maintenance-muted">No upcoming tasks.</p>`}
    </section>`;
}

export function printerTasks(printer: Printer, log: Log, selected: boolean, actions: TaskActions) {
  const tasks = log.tasks.filter((task) => task.printer_id === printer.id).sort(byReminder);
  const last = log.entries.find((entry) => entry.printer_id === printer.id);
  return html`<section class=${selected ? "printers-maintenance-card printers-maintenance-tasks" : "printers-maintenance-card"}
    aria-label=${selected ? "Tasks" : printer.name}>
    <header class="printers-maintenance-heading">
      <h2 class="printers-maintenance-title">${selected ? "Tasks" : printer.name}</h2>
      ${printerTaskControls(printer, selected, actions)}
    </header>
    ${tasks.length ? rows(tasks, log, actions, printer) : html`<p class="printers-maintenance-muted">No tasks scheduled.</p>`}
    ${
      !selected && last
        ? html`<p class="printers-maintenance-hint">Last done: ${last.work} · ${performed(last.performed_on)} · ${actions.author(last)}</p>`
        : nothing
    }
  </section>`;
}

function printerTaskControls(printer: Printer, selected: boolean, actions: TaskActions) {
  if (selected) {
    return actions.admin
      ? html`<button type="button" data-action="secondary" ?disabled=${actions.busy} @click=${actions.add}>Add task</button>`
      : nothing;
  }
  return html`<div class="printers-maintenance-actions">
    ${printer.model ? html`<span class="printers-maintenance-muted">${printer.model}</span>` : nothing}
    <a class="link" href=${actions.href(printer)}>Open ${printer.name}</a>
  </div>`;
}
