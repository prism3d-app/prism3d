import { html, nothing, render } from "lit";

type OpenMenu = {
  readonly trigger: HTMLButtonElement;
  readonly menu: HTMLElement;
  readonly pinned: boolean;
};

const LEAVE_DELAY_MS = 250;

function position({ trigger, menu }: OpenMenu) {
  const button = trigger.getBoundingClientRect();
  const row = trigger.closest(".slicer-page-plate-row, .slicer-page-part")?.getBoundingClientRect();
  const panel = trigger.closest(".slicer-page-panel")?.getBoundingClientRect();
  const { clientWidth, clientHeight } = trigger.ownerDocument.documentElement;
  const { width, height } = menu.getBoundingClientRect();
  const panelGap = 4;
  menu.style.left = `${Math.max(0, Math.min((panel?.right ?? button.right) + panelGap, clientWidth - width))}px`;
  menu.style.top = `${Math.max(0, Math.min(row?.top ?? button.top, clientHeight - height))}px`;
}

function focusItem(menu: HTMLElement, key: string, from?: EventTarget | null) {
  const items = [...menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  const at = from instanceof HTMLButtonElement ? items.indexOf(from) : -1;
  const count = items.length;
  if (key === "Home") items[0]?.focus();
  if (key === "End") items.at(-1)?.focus();
  if (key === "ArrowDown") items[(at + 1) % count]?.focus();
  if (key === "ArrowUp") items[at < 0 ? count - 1 : (at - 1 + count) % count]?.focus();
}

/** One transient overflow menu for the editor's plate and part rows. */
export class RowMenu {
  #open: OpenMenu | undefined;
  #leaveTimer: ReturnType<typeof setTimeout> | undefined;

  render(label: string, plate: string | undefined, items: () => unknown) {
    return html`<div class="slicer-page-row-actions"
        @pointerleave=${this.#leave} @pointerenter=${this.#enter}>
      <button type="button" class="chip slicer-page-row-more" data-plate-actions=${plate ?? nothing}
        ?data-part-actions=${plate === undefined} aria-label=${label} aria-haspopup="menu" aria-expanded="false"
        @pointerenter=${(event: PointerEvent) => this.#hover(event, items)}
        @click=${(event: Event) => this.#click(event, items)}
        @keydown=${(event: KeyboardEvent) => this.#triggerKey(event, items)}>⋯</button>
      <div .popover=${"auto"} class="slicer-page-row-menu" role="menu" aria-label=${label}
        @beforetoggle=${this.#toggle} @keydown=${this.#menuKey}></div>
    </div>`;
  }

  updated() {
    if (this.#open && !this.#open.menu.isConnected) this.close();
  }

  close(restore?: boolean) {
    this.#enter();
    const open = this.#open;
    if (!open) return false;
    this.#open = undefined;
    open.trigger.setAttribute("aria-expanded", "false");
    if (open.menu.isConnected) open.menu.hidePopover();
    if (restore) open.trigger.focus();
    return true;
  }

  escape(event: KeyboardEvent) {
    const open = this.#open;
    if (event.key !== "Escape" || event.defaultPrevented || !open) return false;
    this.close(open.pinned);
    event.preventDefault();
    return true;
  }

  item(label: string, act?: (opener: HTMLButtonElement) => void, danger = false, shortcut?: string) {
    return html`<button type="button" class="slicer-page-row-menu-item" role="menuitem" tabindex="-1"
      aria-keyshortcuts=${shortcut ?? nothing} ?disabled=${!act} ?data-danger=${danger} @click=${() => {
        const opener = this.#open?.trigger;
        if (!opener) return;
        this.close(true);
        act?.(opener);
      }}>${label}</button>`;
  }

  #enter = () => clearTimeout(this.#leaveTimer);

  #leave = (event: PointerEvent) => {
    const open = this.#open;
    if (!open || event.currentTarget !== open.trigger.parentElement || open.pinned || event.pointerType !== "mouse")
      return;
    // Give the pointer time to cross the space between the button and the popover.
    this.#leaveTimer = setTimeout(() => this.close(), LEAVE_DELAY_MS);
  };

  #hover(event: PointerEvent, items: () => unknown) {
    if (event.pointerType === "mouse" && event.buttons === 0) this.#show(event.currentTarget, items);
  }

  #click(event: Event, items: () => unknown) {
    // This button is the native popover invoker, but we own when it opens and takes focus.
    event.preventDefault();
    const open = this.#open;
    if (open?.pinned && open.trigger === event.currentTarget) this.close(true);
    else this.#show(event.currentTarget, items, "Home");
  }

  #triggerKey(event: KeyboardEvent, items: () => unknown) {
    if (this.escape(event)) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    this.#show(event.currentTarget, items, event.key === "ArrowUp" ? "End" : "Home");
  }

  #show(target: EventTarget | null, items: () => unknown, key?: "Home" | "End") {
    if (!(target instanceof HTMLButtonElement)) return;
    const menu = target.nextElementSibling;
    if (!(menu instanceof HTMLElement)) return;
    if (this.#open?.menu !== menu) {
      this.close();
      const open = { trigger: target, menu, pinned: !!key };
      this.#open = open;
      render(items(), menu);
      target.popoverTargetElement = menu;
      menu.showPopover();
      position(open);
      target.setAttribute("aria-expanded", "true");
    } else if (key) this.#open = { trigger: target, menu, pinned: true };
    if (key) focusItem(menu, key);
  }

  #toggle = ({ currentTarget, newState }: ToggleEvent) => {
    const open = this.#open;
    if (open && currentTarget === open.menu && newState === "closed") {
      this.#open = undefined;
      this.#enter();
      open.trigger.setAttribute("aria-expanded", "false");
    }
  };

  #menuKey = (event: KeyboardEvent) => {
    if (this.escape(event)) return;
    if (event.key === "Tab") {
      this.close(true);
      return;
    }
    const menu = this.#open?.menu;
    if (!menu || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    focusItem(menu, event.key, event.target);
  };
}
