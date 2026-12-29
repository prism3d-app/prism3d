import type { ReadValue } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import type { MaintenanceGroup } from "../../settings/preferences";
import type { Change, Draft, Entry, Log, LogAnswer, Printer, Task, TaskDraft } from "./api";
import { history, logHeading, printerLinks } from "./history";
import { dueSections, printerTasks, type TaskActions } from "./tasks";

export type EntryEditor =
  | { readonly kind: "add" }
  | { readonly kind: "correct" | "remove"; readonly entry: Entry; readonly draft: Draft }
  | { readonly kind: "details"; readonly entry: Entry };
export type TaskEditor =
  | { readonly kind: "add-task" }
  | {
      readonly kind: "edit-task" | "remove-task";
      readonly task: Task;
      readonly draft: TaskDraft;
      readonly enabled: boolean;
    };
export type View = { readonly kind: "log" } | EntryEditor | TaskEditor;

export const messages = {
  failed: "The change could not be saved. Try again.",
  invalid: "Check the date, text and interval fields, then try again.",
  missing: "That printer, task or entry is no longer available.",
  forbidden: "You no longer have permission to make that change.",
  task_off: "This task is turned off. Turn it back on before marking it done.",
} as const;
export type Notice = keyof typeof messages;

export interface PageActions {
  readonly busy: boolean;
  readonly admin: boolean;
  readonly href: (printer?: Printer) => string;
  readonly show: (view: View) => void;
  readonly write: (change: Change) => Promise<void>;
  readonly author: (entry: Entry) => string;
}

export function heading(selected: Printer | undefined, addressed: boolean, editing: boolean, actions: PageActions) {
  const title = selected?.name ?? "Maintenance";
  if (editing) {
    const back = html`<button class="link" type="button" ?disabled=${actions.busy}
          @click=${() => actions.show({ kind: "log" })}>‹ ${title}</button>`;
    return logHeading(title, true, undefined, back);
  }
  const back = addressed ? html`<a class="link-chip" href=${actions.href()}>‹ Maintenance</a>` : nothing;
  const description = selected
    ? [selected.model, selected.location].filter(Boolean).join(" · ")
    : "What’s due across your printers, and what was done.";
  return logHeading(title, selected !== undefined, description, back);
}

export function readStatus(read: ReadValue<LogAnswer> | undefined, retry: () => void, reload: () => void) {
  if (!read || read.status === "loading") return html`<p role="status">Loading maintenance…</p>`;
  if (read.status === "ready" && read.data.status === "maintenance_access_changed") {
    return html`<p class="banner" role="alert" data-error="maintenance_access_changed">
      Your printer access changed.
      <button type="button" data-action="secondary" @click=${reload}>Reload</button>
    </p>`;
  }
  if (read.status === "failed") {
    return html`<p class="banner" role="alert" data-error="load_failed">
      Could not load maintenance.
      <button type="button" data-action="secondary" @click=${retry}>Try again</button>
    </p>`;
  }
  return html`<p class="banner" role="alert" data-error="no_access">Maintenance is not available to this session.</p>`;
}

interface Grouping {
  readonly group: MaintenanceGroup;
  readonly select: (group: MaintenanceGroup) => void;
}

interface OverviewActions extends PageActions {
  readonly grouping: Grouping;
  readonly receipts: ReadonlyMap<string, string>;
}

export function work(data: Log, selected: Printer | undefined, actions: OverviewActions) {
  const calendar = taskActions(data, actions, selected !== undefined);
  const entries = selected ? data.entries.filter((entry) => entry.printer_id === selected.id) : data.entries;
  const log = history(entries, data.printers, selected, {
    href: actions.href,
    author: actions.author,
    busy: actions.busy,
    add: () => actions.show({ kind: "add" }),
    correct: (entry) => actions.show({ kind: "correct", entry, draft: entry }),
  });
  const dates = data.tasks.some((task) => !selected || task.printer_id === selected.id)
    ? html`<p class="printers-maintenance-hint">Calendar reminders use UTC dates.</p>`
    : nothing;
  if (selected) return html`${dates}${printerTasks(selected, data, true, calendar)}${log}`;
  const grouped = actions.grouping.group === "printer" && data.printers.length > 0;
  return html`
    ${dates}
    ${data.printers.length ? toolbar(actions) : nothing}
    ${
      grouped
        ? data.printers.map((printer) => printerTasks(printer, data, false, calendar))
        : html`${dueSections(data, calendar)}${log}${printerLinks(data.printers, actions.href)}`
    }`;
}

function taskActions(data: Log, actions: OverviewActions, onPrinter: boolean): TaskActions {
  const byId = new Map(data.entries.map((entry) => [entry.id, entry]));
  return {
    href: actions.href,
    author: actions.author,
    admin: onPrinter && actions.admin,
    busy: actions.busy,
    receipt: (task) => {
      const entry = byId.get(actions.receipts.get(task.id) ?? "");
      return entry?.can_correct ? entry : undefined;
    },
    add: () => actions.show({ kind: "add-task" }),
    edit: (task) => actions.show({ kind: "edit-task", task, draft: task, enabled: task.enabled }),
    complete: (task) => void actions.write({ kind: "complete", task }),
    details: (entry) => actions.show({ kind: "details", entry }),
    undo: (entry) => void actions.write({ kind: "remove", entry }),
  };
}

function toolbar({ grouping, busy, show }: OverviewActions) {
  const groups = { due: "What’s due", printer: "Printer" } as const;
  return html`<div class="printers-maintenance-heading printers-maintenance-toolbar">
    <div role="group" aria-label="Group by" class="printers-maintenance-actions">
      <span class="printers-maintenance-hint">Group by</span>
      ${(["due", "printer"] as const).map(
        (group) => html`<button type="button" class="printers-maintenance-group-button"
          data-action="secondary" aria-pressed=${grouping.group === group}
          @click=${() => grouping.select(group)}>${groups[group]}</button>`,
      )}
    </div>
    <button type="button" data-action="secondary" ?disabled=${busy} @click=${() => show({ kind: "add" })}>Add entry</button>
  </div>`;
}
