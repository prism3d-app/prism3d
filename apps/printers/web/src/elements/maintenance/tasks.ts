import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { Entry, Log, Printer, Task } from "./api";
import { performed } from "./editor";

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

function actionButtons(task: Task, due: boolean, actions: TaskActions) {
  const entry = actions.receipt(task);
  return html`<div class="printers-maintenance-actions">
    ${
      entry
        ? completionActions(entry, actions)
        : task.enabled
          ? html`
      <button type="button" data-action=${due ? "secondary" : "text"}
        ?disabled=${actions.busy} @click=${() => actions.complete(task)}>Mark done</button>`
          : nothing
    }
    ${
      actions.admin
        ? html`<button type="button" data-action="text" aria-label=${`Edit task: ${task.work}${task.part ? ` · ${task.part}` : ""}`}
        ?disabled=${actions.busy} @click=${() => actions.edit(task)}>Edit</button>`
        : nothing
    }
  </div>`;
}

function completionActions(entry: Entry, actions: Pick<TaskActions, "busy" | "details" | "undo">) {
  return html`
    <button type="button" data-action="text" ?disabled=${actions.busy} @click=${() => actions.undo(entry)}>Undo</button>
    <button type="button" data-action="secondary" data-maintenance-completion=${entry.id} ?disabled=${actions.busy}
      @click=${() => actions.details(entry)}>Add details</button>`;
}

function interval(task: Task) {
  const count = task.interval_count;
  return count === 1 ? `Every ${task.interval_unit.slice(0, -1)}` : `Every ${count} ${task.interval_unit}`;
}

function dueText(task: Task, today: string) {
  if (!task.enabled) return "Turned off";
  if (!task.due_on) return "Next date unavailable";
  if (task.due_on === today) return "Due today";
  return html`${task.due_on < today ? "Due since" : "Next due"} ${performed(task.due_on)}`;
}

function taskState(task: Task, today: string) {
  if (!task.enabled) return "off";
  return task.due_on !== null && task.due_on <= today ? "due" : "scheduled";
}

function taskRow(task: Task, today: string, printer: Printer | undefined, actions: TaskActions) {
  const receipt = actions.receipt(task);
  const state = taskState(task, today);
  return html`<li>
    <article aria-label=${task.work} class="printers-maintenance-entry" data-task-state=${state}>
      <div class="printers-maintenance-caption">
        <h3 class="printers-maintenance-work">${task.work}${task.part ? ` · ${task.part}` : ""}</h3>
        <p class="printers-maintenance-muted">
          ${receipt ? html`Done ${performed(receipt.performed_on)} · ` : nothing}${dueText(task, today)} · ${interval(task)}
        </p>
        ${task.last_done_on === null ? html`<p class="printers-maintenance-hint">Counting from ${performed(task.created_on)}, when this task was added.</p>` : nothing}
        ${printer ? html`<a class="link-chip" href=${actions.href(printer)}>${printer.name}</a>` : nothing}
      </div>
      ${actionButtons(task, state === "due", actions)}
    </article>
  </li>`;
}

function byDate(first: Task, second: Task) {
  if (first.enabled !== second.enabled) return first.enabled ? -1 : 1;
  const byDue = (first.due_on ?? "9999-12-31").localeCompare(second.due_on ?? "9999-12-31");
  return byDue || first.work.localeCompare(second.work) || first.id.localeCompare(second.id);
}

function rows(tasks: readonly Task[], today: string, actions: TaskActions, printers?: ReadonlyMap<string, Printer>) {
  return html`<ul class="printers-maintenance-entries">${repeat(
    tasks,
    (task) => task.id,
    (task) => taskRow(task, today, printers?.get(task.printer_id), actions),
  )}</ul>`;
}

export function dueSections(log: Log, actions: TaskActions) {
  const printers = new Map(log.printers.map((printer) => [printer.id, printer]));
  const active = log.tasks.filter((task) => task.enabled).sort(byDate);
  const due = active.filter((task) => task.due_on !== null && task.due_on <= log.today);
  const upcoming = active.filter((task) => task.due_on === null || task.due_on > log.today);
  return html`
    <section class="printers-maintenance-card" aria-label="Due">
      <header class="printers-maintenance-heading">
        <h2 class="printers-maintenance-title">Due</h2>
        ${due.length ? html`<span class="printers-maintenance-tally">${due.length}</span>` : nothing}
      </header>
      ${due.length ? rows(due, log.today, actions, printers) : html`<p class="printers-maintenance-muted">No tasks are due.</p>`}
    </section>
    <section class="printers-maintenance-card" aria-label="Coming up">
      <h2 class="printers-maintenance-title">Coming up</h2>
      ${upcoming.length ? rows(upcoming, log.today, actions, printers) : html`<p class="printers-maintenance-muted">No upcoming tasks.</p>`}
    </section>`;
}

export function printerTasks(printer: Printer, log: Log, selected: boolean, actions: TaskActions) {
  const tasks = log.tasks.filter((task) => task.printer_id === printer.id).sort(byDate);
  const last = log.entries.find((entry) => entry.printer_id === printer.id);
  return html`<section class="printers-maintenance-card" aria-label=${selected ? "Tasks" : printer.name}>
    <header class="printers-maintenance-heading">
      <h2 class="printers-maintenance-title">${selected ? "Tasks" : printer.name}</h2>
      ${printerTaskControls(printer, selected, actions)}
    </header>
    ${tasks.length ? rows(tasks, log.today, actions) : html`<p class="printers-maintenance-muted">No tasks scheduled.</p>`}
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
    <a class="link-chip" href=${actions.href(printer)}>Open ${printer.name}</a>
  </div>`;
}
