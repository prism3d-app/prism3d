import { isLabel } from "@prism3d/shared/cad/shape";
import { nothing, type ReactiveController } from "lit";
import type { Step } from "../../design/design";
import type { OpenDesign } from "../../open/open-design";
import { STEP_TYPES } from "../../step-types";
import type { CadEditor } from "./editor";
import { confirmStepDialog, moveStepDialog, renameDialog, showStepDialog } from "./step-action-dialogs";
import type { StepChange } from "./step-action-impact";
import { moveMenuFocus, showStepMenu, stepMenu, stepMenuTrigger } from "./step-action-menu";
import { StepActionNotice } from "./step-action-notice";
import { type Action, confirmationCommand, type Edit, startConfirmation, type Target } from "./step-action-state";
import type { StepHistoryPreview } from "./step-history";
import { canMoveStep, chooseMove } from "./step-move";
import "./step-actions.css";

function canAct(open: OpenDesign) {
  return !open.editing?.readOnly && !open.agent.busy && !open.shown.unavailable && !open.shown.isBuilding;
}

/** Owns the menu and confirmation. The worker owns the step and its history. */
export class StepActions implements ReactiveController {
  #action: Action | undefined;
  #returnFocus: Target | undefined;
  readonly notice: StepActionNotice;

  constructor(
    private readonly host: CadEditor,
    readonly preview: StepHistoryPreview,
  ) {
    this.notice = new StepActionNotice(host);
    host.addController(this);
  }

  get hasDialog() {
    return this.#action !== undefined && this.#action.kind !== "menu";
  }

  hostDisconnected() {
    this.#action = undefined;
    this.#returnFocus = undefined;
    this.notice.clear();
  }

  hostUpdated() {
    const action = this.#action;
    if (!action) return this.#restoreFocus();
    if (action.target.open !== this.host.design) return this.close();
    if (action.kind === "menu") {
      const { trigger, open } = action.target;
      if (!trigger.isConnected || !canAct(open)) return this.close();
      return showStepMenu(this.host.querySelector<HTMLElement>(".cad-editor-step-menu"), trigger);
    }
    showStepDialog(this.#dialog());
  }

  trigger(open: OpenDesign, step: Step) {
    if (open.editing?.readOnly || !STEP_TYPES.find(step)) return nothing;
    const expanded = this.#action?.kind === "menu" && this.#action.target.step.id === step.id;
    return stepMenuTrigger(step, expanded, !canAct(open), (event) => this.#toggle(open, step, event));
  }

  #toggle(open: OpenDesign, step: Step, event: MouseEvent) {
    const trigger = event.currentTarget;
    if (!(trigger instanceof HTMLButtonElement) || !canAct(open)) return;
    if (this.#action?.target.trigger === trigger) return this.close();
    this.#action = { kind: "menu", target: { open, step, trigger, revision: open.shown.state.number } };
    this.host.requestUpdate();
  }

  close = (focus = false) => {
    const action = this.#action;
    if (!action) return;
    this.#dialog()?.close();
    this.#action = undefined;
    this.#returnFocus = focus ? action.target : undefined;
    this.host.requestUpdate();
  };

  #restoreFocus() {
    const target = this.#returnFocus;
    if (!target) return;
    const trigger = this.host.querySelector<HTMLButtonElement>(`[data-step-actions="${CSS.escape(target.step.id)}"]`);
    if (!trigger || target.open !== this.host.design) {
      this.#returnFocus = undefined;
      return;
    }
    // Worker acceptance and the settled render can arrive in separate updates.
    if (trigger.disabled) return;
    const { activeElement, body } = this.host.ownerDocument;
    this.#returnFocus = undefined;
    if (activeElement === body || activeElement === target.trigger) trigger.focus();
  }

  #dismissMenu = (event: ToggleEvent) => {
    if (event.newState === "closed" && this.#action?.kind === "menu") this.close();
  };

  #menuKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      this.close(true);
    } else if (event.key === "Tab") this.close();
    else moveMenuFocus(event);
  };

  #dialog() {
    return this.host.querySelector<HTMLDialogElement>(".cad-editor-step-dialog");
  }
  #current({ open, revision }: Target) {
    return open === this.host.design && open.shown.state.number === revision && canAct(open);
  }

  #hideMenu() {
    this.host.querySelector<HTMLElement>(".cad-editor-step-menu")?.hidePopover();
    this.host.requestUpdate();
  }

  #rename = () => {
    if (this.#action?.kind !== "menu") return;
    const { target } = this.#action;
    this.#action = { kind: "rename", target, name: target.step.name };
    this.#hideMenu();
  };

  #cancel = (event: Event) => {
    event.preventDefault();
    const action = this.#action;
    if (action && action.kind !== "menu" && !action.pending) this.close(true);
  };

  #input = (event: Event) => {
    if (event.target instanceof HTMLInputElement && this.#action?.kind === "rename" && !this.#action.pending) {
      this.#action = { kind: "rename", target: this.#action.target, name: event.target.value };
      this.host.requestUpdate();
    }
  };

  #save = (event: SubmitEvent) => {
    event.preventDefault();
    const action = this.#action;
    if (action?.kind !== "rename" || action.pending) return;
    const name = action.name.trim();
    if (!isLabel(name)) return this.#refuse(action, "Enter a step name from 1 to 100 characters.");
    const { step } = action.target;
    if (name === step.name) return this.close(true);
    void this.#apply(action, { type: "step.change", step: step.id, name });
  };

  #refuse(action: Edit, issue: string) {
    this.#action = { ...action, issue };
    this.host.requestUpdate();
    if (action.kind === "rename")
      void this.host.updateComplete.then(() => this.host.querySelector<HTMLInputElement>("#cad-step-name")?.focus());
  }

  #confirm(kind: StepChange | "move") {
    if (this.#action?.kind !== "menu") return;
    const { target } = this.#action;
    if (!this.#current(target)) return this.close(true);
    const action = startConfirmation(target, kind);
    this.#action = action;
    this.#hideMenu();
    if (kind === "enabled" && !target.step.enabled) this.#commitConfirmed(action);
  }

  #submitConfirmation = (event: SubmitEvent) => {
    event.preventDefault();
    const action = this.#action;
    if (action && action.kind !== "menu" && action.kind !== "rename" && !action.pending) this.#commitConfirmed(action);
  };

  #commitConfirmed(action: Exclude<Edit, { kind: "rename" }>) {
    const command = confirmationCommand(action);
    if (command) void this.#apply(action, command);
  }

  #selectMove = (event: Event) => {
    const action = this.#action;
    if (action?.kind !== "move" || action.pending || !(event.target instanceof HTMLSelectElement)) return;
    if (!this.#current(action.target))
      return this.#refuse(action, "The design changed. Close this dialog and try again.");
    const { step, open } = action.target;
    const selection = chooseMove(action, event.target.value, step, open.shown.state.design.steps);
    this.#action = { ...action, selection };
    this.host.requestUpdate();
  };

  async #apply(action: Edit, command: unknown) {
    const { target } = action;
    if (!this.#current(target)) return this.#refuse(action, "The design changed. Close this dialog and try again.");
    const pending = { ...action, pending: true } as const;
    this.#action = pending;
    this.host.requestUpdate();
    const result = await target.open.run(command);
    if (this.#action !== pending) return;
    if (!result?.ok) return this.#refuse(action, refusal[action.kind]);
    this.close(action.kind !== "delete");
    if (action.kind === "delete" || action.kind === "move") {
      const { open, revision, step } = target;
      this.notice.show({ kind: action.kind, open, number: revision + 1, name: step.name, step: step.id });
    }
  }

  #renderEdit(action: Edit) {
    if (action.kind === "rename") return renameDialog(action, { save: this.#save, cancel: this.#cancel }, this.#input);
    const events = { save: this.#submitConfirmation, cancel: this.#cancel };
    if (action.kind === "move") return moveStepDialog(action, action.target.step, events, this.#selectMove);
    return action.pending && action.kind === "enabled" && !action.target.step.enabled
      ? nothing
      : confirmStepDialog(action, action.target.step, events);
  }

  render() {
    const action = this.#action;
    if (!action) return nothing;
    if (action.kind !== "menu") return this.#renderEdit(action);
    const { open, step } = action.target;
    return stepMenu(step, {
      toggle: this.#dismissMenu,
      key: this.#menuKey,
      rename: this.#rename,
      changeEnabled: () => this.#confirm("enabled"),
      remove: () => this.#confirm("delete"),
      move: canMoveStep(open.shown.state.design.steps, step) ? () => this.#confirm("move") : undefined,
      viewAfter: this.preview.menuAction(action.target, this.close),
    });
  }
}

const refusal = {
  rename: "CAD couldn’t rename the step. Your entry is still here.",
  enabled: "CAD couldn’t change whether this step runs.",
  delete: "CAD couldn’t delete the step.",
  move: "CAD couldn’t move the step.",
} as const;
