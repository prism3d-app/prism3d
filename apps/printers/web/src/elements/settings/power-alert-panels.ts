import { html, nothing, type TemplateResult } from "lit";
import { validTemplate } from "../../settings/job-alerts";
import { type PowerEdit, type PrinterPower, WATTS } from "../../settings/power-alerts";
import { banner } from "../../settings/view";
import * as view from "./power-alert-view";

export type Panel = "edit" | "message" | "preview" | "review";

export function reviewError(
  draft: view.Draft,
  printer: PrinterPower | undefined,
  result: string | undefined,
  busy: boolean,
) {
  const changed = !busy && (printer?.policy?.revision ?? null) !== draft.revision;
  if (changed || result === "conflict")
    return "The alert, meter or destinations changed. Reload and review them again.";
  if (result === "unconfirmed") return "Could not confirm the save. Reload to check the current settings.";
  return undefined;
}

interface Actions {
  readonly card: (title: string, content: TemplateResult) => TemplateResult;
  readonly go: (panel: Panel, focus?: string) => void;
  readonly close: () => void;
  readonly reloadDestinations: (() => void) | undefined;
  readonly message: string;
  readonly setMessage: (message: string) => void;
  readonly saving: boolean;
  readonly invalid: boolean;
  readonly save: (input: PowerEdit) => void;
}

export function powerPanel(panel: Panel, editor: view.Editor, actions: Actions) {
  const { printer, draft, list } = editor;
  const configuration = view.configuration(draft, printer, list);
  const blocked = editor.busy || (draft.enabled ? !configuration : !printer.policy?.enabled);
  switch (panel) {
    case "review":
      return review(editor, actions, { id: draft.printer, revision: draft.revision, configuration }, blocked);
    case "message":
      return message(editor.id, actions);
    case "preview":
      return preview(editor, actions);
    case "edit":
      return edit(editor, actions, blocked);
  }
}

function edit(editor: view.Editor, { card, go, close, reloadDestinations, setMessage }: Actions, blocked: boolean) {
  return html`${card(
    "Printer power alerts",
    html`
      ${view.editFields(editor)}
      <div class="printers-settings-alert-actions">
        ${view.action("Review", () => go("review"), "review", true, blocked)}
        ${view.action("Cancel", close, "cancel")}
        ${reloadDestinations ? view.action("Reload destinations", reloadDestinations, "reload-destinations") : nothing}
      </div>`,
  )}
    ${
      editor.draft.enabled
        ? view.delivery(editor, () => {
            setMessage(editor.draft.message);
            go("message", "message");
          })
        : nothing
    }`;
}

function review(editor: view.Editor, { card, go, saving, invalid, save }: Actions, input: PowerEdit, blocked: boolean) {
  return card(
    "Review power alert",
    html`
    ${view.review(editor)}
    ${blocked && !saving ? banner("Review the current meter and enabled destinations before saving.") : nothing}
    ${invalid ? banner("Check the threshold, message and selected destinations.") : nothing}
    ${saving ? html`<p role="status">Saving power alert…</p>` : nothing}
    <div class="printers-settings-alert-actions">
      ${view.action("Save alert", () => save(input), "save", true, blocked)}
      ${view.action("Edit", () => go("edit", "review"), "edit", false, saving)}
    </div>`,
  );
}

function message(id: string, { card, go, message, setMessage }: Actions) {
  return card(
    "Power alert message",
    html`
    ${view.messageField(id, message, setMessage)}
    <div class="printers-settings-alert-actions">
      ${view.action("Preview", () => go("preview"), "preview", true, !validTemplate(message, WATTS))}
      ${view.action("Cancel", () => go("edit", "message-open"), "message-cancel")}
    </div>`,
  );
}

function preview(editor: view.Editor, { card, go, message }: Actions) {
  const apply = () => {
    editor.change({ message });
    go("edit", "message-open");
  };
  return card(
    "Preview only",
    html`
    <p>${view.preview(message, editor.printer.name)}</p><p class="quiet">Sample watts. Nothing was sent.</p>
    <div class="printers-settings-alert-actions">
      ${view.action("Apply to draft", apply, "apply", true)}
      ${view.action("Edit", () => go("message", "message"), "message-edit")}
    </div>`,
  );
}
