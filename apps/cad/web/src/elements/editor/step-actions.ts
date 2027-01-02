import { isLabel } from "@prism3d/shared/cad/shape";
import { nothing, type ReactiveController } from "lit";
import { newlyBrokenSteps } from "../../design/checks";
import type { Step } from "../../design/design";
import type { OpenDesign } from "../../open/open-design";
import { STEP_TYPES } from "../../step-types";
import type { CadEditor } from "./editor";
import { renameDialog, type StepToggle, toggleDialog } from "./step-action-dialogs";
import { moveMenuFocus, showStepMenu, stepMenu, stepMenuTrigger } from "./step-action-menu";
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
    }
  | Toggle;

type Toggle = StepToggle & { readonly target: Target };

function canAct(open: OpenDesign) {
  return !open.editing?.readOnly && !open.agent.busy && !open.shown.unavailable && !open.shown.isBuilding;
}

function affectedByTurningOff({ step, open }: Target) {
  if (!step.enabled) return [];
  const { steps } = open.shown.state.design;
  const after = steps.map((one) => (one.id === step.id ? { ...one, enabled: false } : one));
  const affected = new Set(newlyBrokenSteps(steps, after, STEP_TYPES));
  return steps.flatMap(({ id, name }, at) => (affected.has(id) ? { number: at + 1, name } : []));
}

/** Owns the menu and confirmation. The worker owns the step and its history. */
export class StepActions implements ReactiveController {
  #action: Action | undefined;
  #returnFocus: HTMLButtonElement | undefined;

  constructor(private readonly host: CadEditor) {
    host.addController(this);
  }

  get hasDialog() {
    return this.#action !== undefined && this.#action.kind !== "menu";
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
      if (!trigger.isConnected || !canAct(open)) return this.close();
      return showStepMenu(this.host.querySelector<HTMLElement>(".cad-editor-step-menu"), trigger);
    }
    const dialog = this.#dialog();
    if (!dialog || dialog.open) return;
    dialog.showModal();
    dialog.querySelector("input")?.select();
    if (action.kind === "enabled") dialog.querySelector<HTMLButtonElement>("button")?.focus();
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
    const { step } = action.target;
    if (!this.#current(action.target)) {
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

  #changeEnabled = () => {
    if (this.#action?.kind !== "menu") return;
    const { target } = this.#action;
    if (!this.#current(target)) return this.close(true);
    const action: Toggle = { kind: "enabled", target, affected: affectedByTurningOff(target) };
    this.#action = action;
    this.#hideMenu();
    if (!target.step.enabled) void this.#applyToggle(action);
  };

  #submitToggle = (event: SubmitEvent) => {
    event.preventDefault();
    const action = this.#action;
    if (action?.kind === "enabled" && !action.pending) void this.#applyToggle(action);
  };

  async #applyToggle(action: Toggle) {
    const { target, affected } = action;
    if (!this.#current(target))
      return this.#toggleRefused(action, "The design changed. Close this dialog and try again.");
    const pending = { ...action, pending: true } as const;
    this.#action = pending;
    this.host.requestUpdate();
    const { open, step } = target;
    const result = await open.run({
      type: "step.change",
      step: step.id,
      enabled: !step.enabled,
      ...(affected.length > 0 && { allowBroken: true }),
    });
    if (this.#action !== pending) return;
    if (result?.ok) this.close(true);
    else this.#toggleRefused(action, "CAD couldn’t change whether this step runs.");
  }

  #toggleRefused(action: Toggle, issue: string) {
    this.#action = { ...action, issue };
    this.host.requestUpdate();
  }

  render() {
    const action = this.#action;
    if (!action) return nothing;
    if (action.kind !== "menu") {
      if (action.kind === "rename")
        return renameDialog(action, { save: this.#save, cancel: this.#cancel }, this.#input);
      return action.pending && !action.target.step.enabled
        ? nothing
        : toggleDialog(action, action.target.step, { save: this.#submitToggle, cancel: this.#cancel });
    }
    return stepMenu(action.target.step, {
      toggle: this.#dismissMenu,
      key: this.#menuKey,
      rename: this.#rename,
      changeEnabled: this.#changeEnabled,
    });
  }
}
