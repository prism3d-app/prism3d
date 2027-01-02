import type { ReadValue } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import type { Item } from "../../fleet-data/parts-wire";
import type { MaintenanceGroup } from "../../settings/preferences";
import type { Change, Draft, Entry, HoursDraft, Log, LogAnswer, Printer, ProfileId, Task, TaskDraft } from "./api";
import { history, logHeading, printerLinks } from "./history";
import { initialHoursSource, printHoursCard } from "./print-hours";
import { recommendationsCard } from "./recommendations";
import { type RepeatMode, repeatMode } from "./task-schedule";
import { dueSections, printerTasks, type TaskActions } from "./tasks";

export type EntryEditor =
  | { readonly kind: "add" }
  | { readonly kind: "correct" | "remove"; readonly entry: Entry; readonly draft: Draft }
  | { readonly kind: "details"; readonly entry: Entry; readonly stockPart?: string };
export type TaskEditor =
  | { readonly kind: "add-task"; readonly repeat: RepeatMode }
  | {
      readonly kind: "edit-task" | "remove-task";
      readonly task: Task;
      readonly draft: TaskDraft;
      readonly enabled: boolean;
      readonly repeat: RepeatMode;
    };
export type HoursEditor = { readonly kind: "edit-hours"; readonly source: HoursDraft["source"] };
export type View = { readonly kind: "log" } | EntryEditor | TaskEditor | HoursEditor;

export const messages = {
  failed: "The change could not be saved. Try again.",
  invalid: "Check the values you entered, then try again.",
  missing: "That printer, task or entry is no longer available.",
  forbidden: "You no longer have permission to make that change.",
  task_off: "This task is turned off. Turn it back on before marking it done.",
  maintenance_hours_required:
    "This printer has no print hours yet. Enter starting hours before saving a print-hour reminder.",
} as const;
export type Notice = keyof typeof messages;

export function noticeBanner(notice: Notice) {
  return html`<p class="banner" role="alert" tabindex="-1" data-maintenance-notice data-error=${notice}>${messages[notice]}</p>`;
}

export interface ViewOptions {
  readonly focus?: boolean;
  readonly notice?: Notice | undefined;
}
export interface PageActions {
  readonly busy: boolean;
  readonly admin: boolean;
  readonly href: (printer?: Printer) => string;
  readonly show: (view: View, options?: ViewOptions) => void;
  readonly write: (change: Change) => Promise<void>;
  readonly author: (entry: Entry) => string;
  readonly profileName: (profile: ProfileId) => string | undefined;
  readonly stock: readonly Item[] | undefined;
}

export function heading(selected: Printer | undefined, addressed: boolean, editing: boolean, actions: PageActions) {
  const title = selected?.name ?? "Maintenance";
  if (editing) {
    const back = html`<button class="link" type="button" ?disabled=${actions.busy}
          @click=${() => actions.show({ kind: "log" })}>‹ ${title}</button>`;
    return logHeading(title, true, undefined, back);
  }
  const back = addressed ? html`<a class="link link-row" href=${actions.href()}>‹ Maintenance</a>` : nothing;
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
  const tasks = taskActions(data, actions, selected !== undefined);
  const entries = selected ? data.entries.filter((entry) => entry.printer_id === selected.id) : data.entries;
  const log = history(entries, data.printers, selected, {
    href: actions.href,
    author: actions.author,
    busy: actions.busy,
    add: () => actions.show({ kind: "add" }),
    correct: (entry) => actions.show({ kind: "correct", entry, draft: entry }),
  });
  const dates = calendarHint(data.tasks, selected);
  if (selected) {
    const editHours = () => actions.show({ kind: "edit-hours", source: initialHoursSource(selected.print_hours) });
    const author = selected.print_hours.baseline_by;
    return html`${dates}<div class="printers-maintenance-printer-layout">
      ${printerTasks(selected, data, true, tasks)}
      ${log}
      <div class="printers-maintenance-sidebar">
        ${printHoursCard(selected, { ...actions, edit: editHours, enteredBy: author ? actions.profileName(author) : undefined })}
        ${recommendationsCard(selected, data.tasks, { ...actions, editHours })}
      </div>
    </div>`;
  }
  return html`${dates}${overview(data, actions, tasks, log)}`;
}

function calendarHint(tasks: Log["tasks"], selected: Printer | undefined) {
  const hasCalendar = tasks.some(
    (task) => task.interval_unit !== null && (!selected || task.printer_id === selected.id),
  );
  return hasCalendar ? html`<p class="printers-maintenance-hint">Calendar reminders use UTC dates.</p>` : nothing;
}

function overview(data: Log, actions: OverviewActions, tasks: TaskActions, log: ReturnType<typeof history>) {
  const grouped = actions.grouping.group === "printer" && data.printers.length > 0;
  return html`
    ${data.printers.length ? toolbar(actions) : nothing}
    ${
      grouped
        ? data.printers.map((printer) => printerTasks(printer, data, false, tasks))
        : html`${dueSections(data, tasks)}${log}${printerLinks(data.printers, actions.href)}`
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
    add: () => actions.show({ kind: "add-task", repeat: "calendar" }),
    edit: (task) =>
      actions.show({ kind: "edit-task", task, draft: task, enabled: task.enabled, repeat: repeatMode(task) }),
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
