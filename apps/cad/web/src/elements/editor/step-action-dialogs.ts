import { html, nothing } from "lit";
import type { Step } from "../../design/design";
import type { StepChange } from "./step-action-impact";
import type { MoveStep } from "./step-move";

export interface ActionDraft {
  readonly issue?: string;
  readonly pending?: true;
}

interface DialogEvents {
  readonly cancel: (event: Event) => void;
  readonly save: (event: SubmitEvent) => void;
}

export function showStepDialog(dialog: HTMLDialogElement | null) {
  if (!dialog || dialog.open) return;
  dialog.showModal();
  const input = dialog.querySelector("input");
  if (input) input.select();
  else (dialog.querySelector("select") ?? dialog.querySelector("button"))?.focus();
}

export function renameDialog(
  action: ActionDraft & { readonly name: string },
  events: DialogEvents,
  input: (event: Event) => void,
) {
  return html`<dialog class="cad-editor-step-dialog" aria-labelledby="cad-step-dialog-title" @cancel=${events.cancel}>
    <h2 id="cad-step-dialog-title">Rename step</h2>
    <p>The name changes; the model does not.</p>
    <form class="cad-editor-step-form" @submit=${events.save}>
      <label class="cad-editor-inspection-field">Step name
        <input id="cad-step-name" class="cad-editor-inspection-input" .value=${action.name}
          aria-invalid=${!!action.issue} aria-describedby=${action.issue ? "cad-step-action-error" : nothing}
          ?disabled=${action.pending} @input=${input}>
      </label>
      ${warning(action.issue)}
      ${buttons(action.pending, events.cancel, "Save name")}
    </form>
  </dialog>`;
}

export interface AffectedStep {
  readonly number: number;
  readonly name: string;
}

export type StepConfirmation = ActionDraft & {
  readonly kind: StepChange;
  readonly affected: readonly AffectedStep[];
};

function confirmationText(kind: StepChange, enabled: boolean) {
  if (kind === "delete")
    return { verb: "Delete", action: "Delete step", detail: "This removes the step, not its later steps." };
  return enabled
    ? { verb: "Turn off", action: "Turn off step", detail: "This keeps the step in the list without running it." }
    : { verb: "Turn back on", action: "Turn back on", detail: "CAD will run this step again." };
}

export function confirmStepDialog(confirm: StepConfirmation, step: Step, events: DialogEvents) {
  const { affected, pending } = confirm;
  const { verb, action, detail } = confirmationText(confirm.kind, step.enabled);
  return html`<dialog class="cad-editor-step-dialog" aria-labelledby="cad-step-dialog-title" @cancel=${events.cancel}>
    <h2 id="cad-step-dialog-title">${verb} ${step.name}?</h2>
    <form class="cad-editor-step-form" @submit=${events.save}>
      <p>${detail}</p>
      ${consequences(affected)}
      <p class="cad-editor-inspection-note">The last good model stays visible if the rebuild fails. You can undo this change.</p>
      ${warning(confirm.issue)}
      ${buttons(pending, events.cancel, action)}
    </form>
  </dialog>`;
}

export function moveStepDialog(
  move: MoveStep & ActionDraft,
  step: Step,
  events: DialogEvents,
  choose: (event: Event) => void,
) {
  const { selection, pending } = move;
  return html`<dialog class="cad-editor-step-dialog cad-editor-move-dialog" aria-labelledby="cad-step-dialog-title"
    @cancel=${events.cancel}>
    <h2 id="cad-step-dialog-title">Move ${step.name}</h2>
    <form class="cad-editor-step-form" @submit=${events.save}>
      <p>Check the new position before rebuilding.</p>
      <label class="cad-editor-inspection-field">New position
        <select class="cad-editor-inspection-input" .value=${selection?.destination.key ?? ""} ?disabled=${pending}
          @change=${choose}>
          <option value="">Choose a position</option>
          ${move.destinations.map(({ key, title }) => html`<option value=${key}>${title}</option>`)}
        </select>
      </label>
      <div aria-live="polite">${selection ? consequences(selection.affected, "No steps would break.") : nothing}</div>
      ${warning(move.issue)}
      ${buttons(pending, events.cancel, selection?.destination.action ?? "Move step", !selection || selection.affected.length > 0)}
    </form>
  </dialog>`;
}

function consequences(steps: readonly AffectedStep[], none = "No later steps would break.") {
  if (!steps.length) return html`<p>${none}</p>`;
  return html`<p class="cad-editor-step-danger">${steps.length === 1 ? "1 step" : `${steps.length} steps`} would break</p>
    <ul class="cad-editor-step-dependents" aria-label="Affected steps">
      ${steps.map(({ number, name }) => html`<li>${String(number).padStart(2, "0")} ${name}</li>`)}
    </ul>`;
}

function warning(issue: string | undefined) {
  return issue ? html`<p id="cad-step-action-error" class="cad-editor-step-danger" role="alert">${issue}</p>` : nothing;
}

function buttons(pending: true | undefined, cancel: DialogEvents["cancel"], submit: string, blocked = false) {
  return html`<div class="cad-editor-step-buttons">
    <button type="button" data-action="secondary" ?disabled=${pending} @click=${cancel}>Cancel</button>
    <button type="submit" data-action="primary" ?disabled=${pending || blocked}>${submit}</button>
  </div>`;
}
