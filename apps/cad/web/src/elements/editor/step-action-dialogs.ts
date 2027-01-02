import { html, nothing } from "lit";
import { newlyBrokenSteps } from "../../design/checks";
import type { Step } from "../../design/design";
import { STEP_TYPES } from "../../step-types";

interface Draft {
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
  else dialog.querySelector("button")?.focus();
}

export function renameDialog(
  action: Draft & { readonly name: string },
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

export type StepToggle = Draft & {
  readonly kind: "enabled";
  readonly affected: readonly AffectedStep[];
};

export function affectedByTurningOff(step: Step, steps: readonly Step[]) {
  if (!step.enabled) return [];
  const after = steps.map((one) => (one.id === step.id ? { ...one, enabled: false } : one));
  const affected = new Set(newlyBrokenSteps(steps, after, STEP_TYPES));
  return steps.flatMap(({ id, name }, at) => (affected.has(id) ? { number: at + 1, name } : []));
}

export function toggleDialog(action: StepToggle, step: Step, events: DialogEvents) {
  const { affected, pending } = action;
  const turn = step.enabled ? "Turn off" : "Turn back on";
  return html`<dialog class="cad-editor-step-dialog" aria-labelledby="cad-step-dialog-title" @cancel=${events.cancel}>
    <h2 id="cad-step-dialog-title">${turn} ${step.name}?</h2>
    <form class="cad-editor-step-form" @submit=${events.save}>
      <p>${step.enabled ? "This keeps the step in the list without running it." : "CAD will run this step again."}</p>
      ${consequences(affected)}
      <p class="cad-editor-inspection-note">The last good model stays visible if the rebuild fails. You can undo this change.</p>
      ${warning(action.issue)}
      ${buttons(pending, events.cancel, step.enabled ? "Turn off step" : "Turn back on")}
    </form>
  </dialog>`;
}

function consequences(steps: readonly AffectedStep[]) {
  if (!steps.length) return html`<p>No later steps would break.</p>`;
  return html`<p class="cad-editor-step-danger">${steps.length === 1 ? "1 step" : `${steps.length} steps`} would break</p>
    <ul class="cad-editor-step-dependents" aria-label="Affected steps">
      ${steps.map(({ number, name }) => html`<li>${String(number).padStart(2, "0")} ${name}</li>`)}
    </ul>`;
}

function warning(issue: string | undefined) {
  return issue ? html`<p id="cad-step-action-error" class="cad-editor-step-danger" role="alert">${issue}</p>` : nothing;
}

function buttons(pending: true | undefined, cancel: DialogEvents["cancel"], submit: string) {
  return html`<div class="cad-editor-step-buttons">
    <button type="button" data-action="secondary" ?disabled=${pending} @click=${cancel}>Cancel</button>
    <button type="submit" data-action="primary" ?disabled=${pending}>${submit}</button>
  </div>`;
}
