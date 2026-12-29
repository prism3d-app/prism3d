import { html, nothing } from "lit";
import type { Draft, Entry, Task, TaskDraft } from "./api";
import { performed, saveActions, submit } from "./editor";

const units: Record<TaskDraft["interval_unit"], string> = {
  days: "Days",
  weeks: "Weeks",
  months: "Months",
  years: "Years",
};

interface Actions {
  readonly busy: boolean;
  readonly cancel: () => void;
  readonly save: (form: HTMLFormElement) => void;
}

function text(form: FormData, name: string) {
  return String(form.get(name) ?? "").trim();
}

export function taskDraft(form: HTMLFormElement): TaskDraft | undefined {
  const fields = new FormData(form);
  const unit = fields.get("interval_unit");
  if (unit !== "days" && unit !== "weeks" && unit !== "months" && unit !== "years") return;
  return {
    work: text(fields, "work"),
    part: text(fields, "part") || null,
    interval_count: Number(fields.get("interval_count")),
    interval_unit: unit,
  };
}

export function detailsDraft(form: HTMLFormElement, entry: Entry): Draft {
  const data = new FormData(form);
  return {
    work: entry.work,
    part: entry.part,
    performed_on: text(data, "performed_on"),
    note: text(data, "note") || null,
  };
}

export function taskForm(
  draft: TaskDraft | undefined,
  task: Task | undefined,
  today: string,
  actions: Actions & { readonly remove?: (form: HTMLFormElement) => void },
) {
  const name = task ? "Edit task" : "Add task";
  return html`<form class="printers-maintenance-card printers-maintenance-form" aria-label=${name} @submit=${submit(actions.save)}>
    <h2 class="printers-maintenance-title" tabindex="-1">${name}</h2>
    <p class="printers-maintenance-muted">Admins manage tasks. Everyone who can use this printer can mark them done.</p>
    <fieldset class="printers-maintenance-fields" ?disabled=${actions.busy}>
      <label class="text-field">Task
        <input class="printers-maintenance-input" name="work" required maxlength="200" .value=${draft?.work ?? ""}>
      </label>
      <div class="text-field">
        <label for="maintenance-task-part">Part of the printer (optional)</label>
        <input class="printers-maintenance-input" id="maintenance-task-part" name="part" maxlength="120"
          aria-describedby="maintenance-task-part-hint" .value=${draft?.part ?? ""}>
        <span class="printers-maintenance-hint" id="maintenance-task-part-hint">Free text, such as “AMS 2”. It appears beside the task name.</span>
      </div>
      <div class="printers-maintenance-interval">
        <label class="text-field">Every
          <input class="printers-maintenance-input" name="interval_count" type="number" min="1" max="999" step="1"
            .value=${String(draft?.interval_count ?? 1)} required>
        </label>
        <label class="text-field">Calendar unit
          <select class="printers-maintenance-input" name="interval_unit">
            ${Object.entries(units).map(
              ([value, label]) => html`<option value=${value}
              ?selected=${value === (draft?.interval_unit ?? "months")}>${label}</option>`,
            )}
          </select>
        </label>
      </div>
      ${
        task
          ? html`<div class="text-field">
              <label for="maintenance-task-reminder">Reminder</label>
              <select class="printers-maintenance-input" id="maintenance-task-reminder" name="enabled" aria-describedby="maintenance-task-reminder-hint">
                <option value="on" ?selected=${task.enabled}>On</option>
                <option value="off" ?selected=${!task.enabled}>Off</option>
              </select>
              <span class="printers-maintenance-hint" id="maintenance-task-reminder-hint">Turning a reminder off keeps its baseline and removes its due hint.</span>
            </div>`
          : html`<div class="text-field">
              <label for="maintenance-task-last-done">Last done (optional)</label>
              <input class="printers-maintenance-input" id="maintenance-task-last-done" name="last_done_on" type="date"
                max=${today} min="0001-01-01" aria-describedby="maintenance-task-last-done-hint">
              <span class="printers-maintenance-hint" id="maintenance-task-last-done-hint">Leave empty to start counting on the day you add the task (UTC).</span>
            </div>`
      }
      ${saveActions(task ? "Save changes" : "Add task", actions.cancel)}
      ${actions.remove ? html`<button type="button" data-action="text" @click=${remove(actions.remove)}>Remove task</button>` : nothing}
    </fieldset>
  </form>`;
}

function remove(action: NonNullable<Parameters<typeof taskForm>[3]["remove"]>) {
  return (event: Event) => {
    const button = event.currentTarget;
    if (button instanceof HTMLButtonElement && button.form) action(button.form);
  };
}

export function removeTask(task: Task, busy: boolean, cancel: () => void, confirm: () => void) {
  return html`<section class="printers-maintenance-card printers-maintenance-form" aria-label="Remove task">
    <h2 class="printers-maintenance-title" tabindex="-1">Remove this task?</h2>
    <p>${task.work}${task.part ? ` · ${task.part}` : ""}</p>
    <p class="printers-maintenance-muted">This removes the reminder. Completed work stays in History.</p>
    <div class="printers-maintenance-actions">
      <button type="button" data-action="primary" ?disabled=${busy} @click=${confirm}>Remove task</button>
      <button type="button" data-action="secondary" ?disabled=${busy} @click=${cancel}>Cancel</button>
    </div>
  </section>`;
}

export function detailsForm(entry: Entry, today: string, actions: Actions) {
  return html`<form class="printers-maintenance-card printers-maintenance-form" aria-label="Add details" @submit=${submit(actions.save)}>
    <h2 class="printers-maintenance-title" tabindex="-1">Add details</h2>
    <p class="printers-maintenance-muted">${entry.work}${entry.part ? ` · ${entry.part}` : ""} · ${performed(entry.performed_on)}</p>
    <fieldset class="printers-maintenance-fields" ?disabled=${actions.busy}>
      <div class="text-field">
        <label for="maintenance-completion-date">Date</label>
        <input class="printers-maintenance-input" id="maintenance-completion-date" name="performed_on" type="date"
          max=${today} min="0001-01-01" required aria-describedby="maintenance-completion-date-hint" .value=${entry.performed_on}>
        <span class="printers-maintenance-hint" id="maintenance-completion-date-hint">Mark done uses today’s date in UTC. Change it to the date you did the work.</span>
      </div>
      <label class="text-field">Note (optional)
        <textarea class="printers-maintenance-input" rows="2" name="note" maxlength="2000" .value=${entry.note ?? ""}></textarea>
      </label>
      ${saveActions("Save changes", actions.cancel)}
    </fieldset>
  </form>`;
}
