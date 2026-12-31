import { isLabel } from "@prism3d/shared/cad/shape";
import { html, nothing, type ReactiveController } from "lit";
import type { Step } from "../../design/design";
import type { OpenDesign } from "../../open/open-design";
import { STEP_TYPES } from "../../step-types";
import type { CadEditor } from "./editor";
import "./step-actions.css";

interface Target {
  readonly open: OpenDesign;
  readonly revision: number;
  readonly step: Step;
  readonly trigger: HTMLButtonElement;
}

type Action =
  | { readonly kind: "menu"; readonly target: Target }
  | {
      readonly kind: "rename";
      readonly target: Target;
      readonly name: string;
      readonly issue?: string;
      readonly pending?: true;
    };

function canRename(open: OpenDesign) {
  return !open.editing?.readOnly && !open.agent.busy && !open.shown.unavailable && !open.shown.isBuilding;
}

/** Owns only the menu and the draft name. The worker owns the step and its history. */
export class StepActions implements ReactiveController {
  #action: Action | undefined;
  #returnFocus: HTMLButtonElement | undefined;

  constructor(private readonly host: CadEditor) {
    host.addController(this);
  }

  get renaming() {
    return this.#action?.kind === "rename";
  }

  hostDisconnected() {
    this.#action = undefined;
    this.#returnFocus = undefined;
  }

  hostUpdated() {
    const action = this.#action;
    if (!action) return this.#restoreFocus();
    if (action.target.open !== this.host.design) return this.close();
    if (action.kind === "menu") {
      const { trigger, open } = action.target;
      if (!trigger.isConnected || !canRename(open)) return this.close();
      return this.#showMenu(trigger);
    }
    const dialog = this.host.querySelector<HTMLDialogElement>(".cad-editor-rename-step");
    if (!dialog || dialog.open) return;
    dialog.showModal();
    dialog.querySelector("input")?.select();
  }

  trigger(open: OpenDesign, step: Step) {
    if (open.editing?.readOnly || !STEP_TYPES.find(step)) return nothing;
    return html`<button type="button" class="chip cad-editor-step-actions" aria-label=${`Step actions for ${step.name}`}
      aria-haspopup="menu" aria-expanded=${this.#action?.kind === "menu" && this.#action.target.step.id === step.id}
      ?disabled=${!canRename(open)} @click=${(event: MouseEvent) => this.#toggle(open, step, event)}>
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
        <circle cx="3" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="13" cy="8" r="1.25"/>
      </svg>
    </button>`;
  }

  #toggle(open: OpenDesign, step: Step, event: MouseEvent) {
    const trigger = event.currentTarget;
    if (!(trigger instanceof HTMLButtonElement) || !canRename(open)) return;
    if (this.#action?.target.trigger === trigger) return this.close();
    this.#action = { kind: "menu", target: { open, step, trigger, revision: open.shown.state.number } };
    this.host.requestUpdate();
  }

  #showMenu(trigger: HTMLButtonElement) {
    const menu = this.host.querySelector<HTMLElement>(".cad-editor-step-menu");
    if (!menu || menu.matches(":popover-open")) return;
    menu.showPopover();
    const anchor = trigger.getBoundingClientRect();
    const { clientWidth, clientHeight } = this.host.ownerDocument.documentElement;
    menu.style.left = `${Math.max(8, Math.min(anchor.left, clientWidth - menu.offsetWidth - 8))}px`;
    const top = anchor.bottom + menu.offsetHeight + 8 <= clientHeight ? anchor.bottom : anchor.top - menu.offsetHeight;
    menu.style.top = `${Math.max(8, top)}px`;
    menu.querySelector("button")?.focus();
  }

  close = (focus = false) => {
    const action = this.#action;
    if (!action) return;
    if (action.kind === "rename") this.host.querySelector<HTMLDialogElement>(".cad-editor-rename-step")?.close();
    this.#action = undefined;
    this.#returnFocus = focus ? action.target.trigger : undefined;
    this.host.requestUpdate();
  };

  #restoreFocus() {
    const trigger = this.#returnFocus;
    if (!trigger) return;
    if (!trigger.isConnected) {
      this.#returnFocus = undefined;
      return;
    }
    // Worker acceptance and the settled render can arrive in separate updates.
    if (trigger.disabled) return;
    const { activeElement, body } = this.host.ownerDocument;
    this.#returnFocus = undefined;
    if (activeElement === body || activeElement === trigger) trigger.focus();
  }

  #dismissMenu = (event: ToggleEvent) => {
    if (event.newState === "closed" && this.#action?.kind === "menu") this.close();
  };

  #menuKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape" && event.key !== "Tab") return;
    if (event.key === "Escape") {
      event.preventDefault();
      this.close(true);
    } else this.close();
  };

  #rename = () => {
    if (this.#action?.kind !== "menu") return;
    const { target } = this.#action;
    this.#action = { kind: "rename", target, name: target.step.name };
    this.host.querySelector<HTMLElement>(".cad-editor-step-menu")?.hidePopover();
    this.host.requestUpdate();
  };

  #cancel = (event: Event) => {
    event.preventDefault();
    if (this.#action?.kind === "rename" && !this.#action.pending) this.close(true);
  };

  #input = (event: Event) => {
    if (event.target instanceof HTMLInputElement && this.#action?.kind === "rename" && !this.#action.pending) {
      this.#action = { kind: "rename", target: this.#action.target, name: event.target.value };
      this.host.requestUpdate();
    }
  };

  #save = async (event: SubmitEvent) => {
    event.preventDefault();
    const submission = this.#submission();
    if (!submission) return;
    const { action, name } = submission;
    const { open, step } = action.target;
    const pending = { kind: "rename", target: action.target, name, pending: true } as const;
    this.#action = pending;
    this.host.requestUpdate();
    const result = await open.run({ type: "step.change", step: step.id, name });
    if (this.#action !== pending) return;
    if (result?.ok) this.close(true);
    else this.#refuse(action, "CAD couldn’t rename the step. Your entry is still here.");
  };

  #submission() {
    const action = this.#action;
    if (action?.kind !== "rename" || action.pending) return;
    const name = action.name.trim();
    if (!isLabel(name)) return this.#refuse(action, "Enter a step name from 1 to 100 characters.");
    const { open, revision, step } = action.target;
    if (open !== this.host.design || open.shown.state.number !== revision || !canRename(open)) {
      return this.#refuse(action, "The design changed. Close this dialog and try again.");
    }
    if (name === step.name) return this.close(true);
    return { action, name };
  }

  #refuse(action: Extract<Action, { kind: "rename" }>, issue: string) {
    this.#action = { ...action, issue };
    this.host.requestUpdate();
    void this.host.updateComplete.then(() => this.host.querySelector<HTMLInputElement>("#cad-step-name")?.focus());
  }

  render() {
    const action = this.#action;
    if (!action) return nothing;
    if (action.kind === "menu")
      return html`<div class="cad-editor-step-menu" .popover=${"auto"} role="menu"
        aria-label="Step actions" @toggle=${this.#dismissMenu} @keydown=${this.#menuKey}>
        <button type="button" class="cad-editor-menu-item" role="menuitem" @click=${this.#rename}>Rename…</button>
      </div>`;
    return html`<dialog class="cad-editor-rename-step" aria-labelledby="cad-rename-step-title"
      @cancel=${this.#cancel}>
      <h2 id="cad-rename-step-title">Rename step</h2>
      <p>The name changes; the model does not.</p>
      <form class="cad-editor-rename-form" @submit=${this.#save}>
        <label class="cad-editor-inspection-field">Step name
          <input id="cad-step-name" class="cad-editor-inspection-input" .value=${action.name}
            aria-invalid=${!!action.issue} aria-describedby=${action.issue ? "cad-step-name-error" : nothing}
            ?disabled=${action.pending} @input=${this.#input}>
        </label>
        ${
          action.issue
            ? html`<p id="cad-step-name-error" class="cad-editor-step-name-error" role="alert">${action.issue}</p>`
            : nothing
        }
        <div class="cad-editor-rename-buttons">
          <button type="submit" data-action="primary" ?disabled=${action.pending}>Save name</button>
          <button type="button" data-action="secondary" ?disabled=${action.pending} @click=${this.#cancel}>Cancel</button>
        </div>
      </form>
    </dialog>`;
  }
}
