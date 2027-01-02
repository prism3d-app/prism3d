import { html, nothing } from "lit";
import type { Step } from "../../design/design";
import { STEP_TYPES } from "../../step-types";

interface Events {
  readonly toggle: (event: ToggleEvent) => void;
  readonly key: (event: KeyboardEvent) => void;
  readonly rename: () => void;
  readonly changeEnabled: () => void;
  readonly remove: () => void;
  readonly move?: (() => void) | undefined;
  readonly viewAfter?: (() => void) | undefined;
}

export function stepMenuTrigger(step: Step, expanded: boolean, disabled: boolean, toggle: (event: MouseEvent) => void) {
  return html`<button type="button" class="chip cad-editor-step-actions" aria-label=${`Step actions for ${step.name}`}
    data-step-actions=${step.id} aria-haspopup="menu" aria-expanded=${expanded} ?disabled=${disabled} @click=${toggle}>
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
      <circle cx="3" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="13" cy="8" r="1.25"/>
    </svg>
  </button>`;
}

export function stepMenu(step: Step, { toggle, key, rename, changeEnabled, remove, move, viewAfter }: Events) {
  return html`<div class="cad-editor-step-menu" .popover=${"auto"} role="menu"
    aria-label="Step actions" @toggle=${toggle} @keydown=${key}>
    <button type="button" class="cad-editor-menu-item" role="menuitem" @click=${rename}>Rename…</button>
    ${
      STEP_TYPES.find(step)?.fixedFirst
        ? nothing
        : html`<button type="button" class="cad-editor-menu-item" role="menuitem" @click=${changeEnabled}>
      ${step.enabled ? "Turn off…" : "Turn back on"}
    </button>`
    }
    ${
      viewAfter
        ? html`<button type="button" class="cad-editor-menu-item" role="menuitem" @click=${viewAfter}>
      View after this step
    </button>`
        : nothing
    }
    ${move ? html`<button type="button" class="cad-editor-menu-item" role="menuitem" @click=${move}>Move…</button>` : nothing}
    <button type="button" class="cad-editor-menu-item" role="menuitem" @click=${remove}>Delete…</button>
  </div>`;
}

export function showStepMenu(menu: HTMLElement | null, trigger: HTMLButtonElement) {
  if (!menu || menu.matches(":popover-open")) return;
  menu.showPopover();
  const anchor = trigger.getBoundingClientRect();
  const { clientWidth, clientHeight } = menu.ownerDocument.documentElement;
  menu.style.left = `${Math.max(8, Math.min(anchor.left, clientWidth - menu.offsetWidth - 8))}px`;
  const top = anchor.bottom + menu.offsetHeight + 8 <= clientHeight ? anchor.bottom : anchor.top - menu.offsetHeight;
  menu.style.top = `${Math.max(8, top)}px`;
  menu.querySelector("button")?.focus();
}

export function moveMenuFocus(event: KeyboardEvent) {
  const { key, currentTarget, target } = event;
  if ((key !== "ArrowDown" && key !== "ArrowUp") || !(currentTarget instanceof HTMLElement)) return;
  const controls = [...currentTarget.querySelectorAll<HTMLButtonElement>("button[role=menuitem]")];
  const at = target instanceof HTMLButtonElement ? controls.indexOf(target) : -1;
  const direction = key === "ArrowDown" ? 1 : -1;
  event.preventDefault();
  controls[(at + direction + controls.length) % controls.length]?.focus();
}
