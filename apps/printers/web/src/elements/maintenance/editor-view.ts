import { html, nothing } from "lit";
import type { Log, Printer } from "./api";
import { addForm, collect, editForm, removal } from "./editor";
import { type EntryEditor, messages, type PageActions, type TaskEditor, type View } from "./presentation";
import { printHoursForm } from "./print-hours";
import { detailsDraft, detailsForm, removeTask, taskDraft, taskForm } from "./task-editor";

type EditorView = Exclude<View, { kind: "log" }>;

export function editor(data: Log, view: EditorView, selected: Printer | undefined, actions: PageActions) {
  if (view.kind === "edit-hours") {
    if (!selected || !actions.admin) return nothing;
    return printHoursForm(selected, view.source, {
      busy: actions.busy,
      cancel: () => actions.show({ kind: "log" }),
      choose: (source) => actions.show({ ...view, source }, { focus: false }),
      save: (draft) => void actions.write({ kind: "set-hours", printer: selected.id, draft }),
    });
  }
  if (view.kind === "add-task" || "task" in view) {
    return selected && actions.admin ? tasks(data, view, selected, actions) : nothing;
  }
  if (view.kind === "add") {
    return addForm(data.printers, selected?.id, {
      busy: actions.busy,
      cancel: () => actions.show({ kind: "log" }),
      save: (form) => {
        const choice = new FormData(form).get("printer");
        const printer = data.printers.find(({ id }) => id === choice);
        if (printer) void actions.write({ kind: "add", printer: printer.id, draft: collect(form) });
      },
    });
  }
  return editEntry(data, view, actions);
}

function editEntry(data: Log, view: Exclude<EntryEditor, { kind: "add" }>, actions: PageActions) {
  const { busy, show, write } = actions;
  const cancel = () => show({ kind: "log" });
  const entry = data.entries.find(({ id }) => id === view.entry.id);
  const printer = data.printers.find(({ id }) => id === entry?.printer_id);
  if (!entry?.can_correct || !printer) return unavailable;
  if (view.kind === "details") {
    return detailsForm(
      entry,
      data.today,
      {
        busy,
        cancel,
        save: (form) => {
          const stockPartId = new FormData(form).get("stock_part_id");
          void write({
            kind: "correct",
            entry,
            draft: detailsDraft(form, entry),
            ...(typeof stockPartId === "string" && stockPartId ? { stockPartId } : {}),
          });
        },
      },
      {
        items: actions.stock,
        part: view.stockPart,
        choose: (stockPart) => show({ ...view, stockPart }, { focus: false }),
      },
    );
  }
  const author = actions.author(entry);
  return view.kind === "remove"
    ? removal(entry, printer, author, { busy, cancel: () => show({ ...view, kind: "correct" }) }, () => {
        void write({ kind: "remove", entry });
      })
    : editForm(entry, view.draft, printer, author, {
        busy,
        cancel,
        save: (form) => void write({ kind: "correct", entry, draft: collect(form) }),
        remove: (form) => show({ kind: "remove", entry, draft: collect(form) }),
      });
}

const unavailable = html`<p role="alert" class="banner">${messages.missing}</p>`;

function tasks(data: Log, view: TaskEditor, printer: Printer, { busy, show, write }: PageActions) {
  const cancel = () => show({ kind: "log" });
  const schedule = {
    mode: view.repeat,
    choose: (repeat: TaskEditor["repeat"]) => show({ ...view, repeat }, { focus: false }),
  };
  if (view.kind === "add-task") {
    return taskForm(
      undefined,
      undefined,
      { today: data.today, schedule },
      {
        busy,
        cancel,
        save: (form) => {
          const task = taskDraft(form, view.repeat);
          const date = new FormData(form).get("last_done_on");
          if (task)
            void write({
              kind: "add-task",
              printer: printer.id,
              task,
              lastDone: typeof date === "string" && date ? date : null,
            });
        },
      },
    );
  }
  const task = data.tasks.find(({ id }) => id === view.task.id);
  if (!task) return unavailable;
  if (view.kind === "remove-task") {
    return removeTask(
      task,
      busy,
      () => show({ ...view, kind: "edit-task" }),
      () => void write({ kind: "remove-task", task }),
    );
  }
  return taskForm(
    view.draft,
    { ...task, enabled: view.enabled },
    { today: data.today, schedule },
    {
      busy,
      cancel,
      save: (form) => {
        const draft = taskDraft(form, view.repeat);
        const enabled = new FormData(form).get("enabled") === "on";
        if (draft) void write({ kind: "edit-task", task, draft, enabled });
      },
      remove: (form) => {
        const draft = taskDraft(form, view.repeat);
        const enabled = new FormData(form).get("enabled") === "on";
        if (draft) show({ ...view, kind: "remove-task", task, draft, enabled });
      },
    },
  );
}
