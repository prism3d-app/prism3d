import { html, nothing } from "lit";
import type { Choices, Command, Entry, Workshop } from "../../contract";
import { edit } from "./editor";
import type { Screen } from "./rules";
import { action, card, destination, problem, row, summary, title, warning, when } from "./views";

type Open = (screen: Screen, focus?: string) => void;

export function browse({ rules, choices }: Workshop, open: Open, refresh: () => void) {
  return card(
    "Workshop automations",
    html`
    <p>Automations run on the server, even when this browser closes.</p>
    ${
      rules.length
        ? rules.map((entry) => {
            const { rule, id, problem: stopped } = entry.status;
            const issue = stopped ?? problem(choices, rule);
            return row(
              entry.name || title(rule.trigger),
              html`
        <span data-mode=${rule.mode}>${rule.mode} · ${when(choices, rule.trigger)}</span>
        ${issue ? warning(issue) : html`Notify ${destination(choices, rule.notify)?.label}`}`,
              () => open({ kind: "inspect", entry }),
              id,
            );
          })
        : html`<p role="status" data-state="empty">No automations yet.</p>`
    }
    <div class="automations-page-actions">
      ${action("New automation", () => open({ kind: "new" }), true)}
      ${action("Refresh", refresh)}
    </div>`,
    [
      "Connections",
      "Use events and readings already available in this workshop. Automations can notify a configured destination. They cannot operate equipment.",
    ],
  );
}

export function inspect(choices: Choices, entry: Entry, open: Open) {
  const { rule, id, problem: stopped } = entry.status;
  const missing = problem(choices, rule);
  const issue = stopped ?? missing;
  return card(
    entry.name || title(rule.trigger),
    html`
    <p>${rule.mode}</p>${issue ? warning(issue) : nothing}${summary(choices, rule)}
    <div class="automations-page-actions">
      ${action("Edit", () => open({ kind: "edit", editor: edit(entry) }), true)}
      ${
        rule.mode === "Enabled"
          ? action("Disable", () => open({ kind: "Disable", entry }))
          : action("Enable", () => open({ kind: "Enable", entry }), false, !!missing)
      }
      ${action("Delete", () => open({ kind: "Delete", entry }))}
      ${action("Back", () => open({ kind: "list" }, id))}
    </div>`,
  );
}

export function confirm(
  kind: "Enable" | "Disable" | "Delete",
  entry: Entry,
  open: Open,
  submit: (command: Command) => void,
) {
  const { id, revision: expected, rule } = entry.status;
  const message = {
    Enable: "Start with new evidence only. Existing events will not send notifications.",
    Disable: "The automation will stop and pending timers will be cleared. Run history will be kept.",
    Delete:
      "This will permanently delete the automation and its run history. Notifications already sent cannot be recalled.",
  };
  const command: Command =
    kind === "Delete"
      ? { Delete: { id, expected } }
      : { SetMode: { id, expected, mode: kind === "Enable" ? "Enabled" : "Disabled" } };
  return card(
    kind === "Delete" ? "Delete this automation?" : `${kind} ${entry.name || title(rule.trigger)}?`,
    html`<p>${entry.name}</p><p>${message[kind]}</p>
    <div class="automations-page-actions">${action(`${kind} automation`, () => submit(command), true)}
    ${action("Cancel", () => open({ kind: "inspect", entry }))}</div>`,
  );
}
