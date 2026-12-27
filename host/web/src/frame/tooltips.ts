import { html, type LitElement, nothing } from "lit";

/** Tooltip state follows pointer and keyboard independently; neither takes focus. */
export class SidebarTooltips {
  #hover: HTMLElement | null = null;
  #focus: HTMLElement | null = null;

  constructor(private readonly frame: LitElement) {}

  label(id: string, text: string) {
    // A control removed under the pointer never hears it leave.
    const shown = [this.#hover, this.#focus].some((node) => node?.isConnected && node.dataset["sidebarTooltip"] === id);
    if (!shown) return nothing;
    return html`<span class="sidebar-tooltip" role="tooltip">${text}</span>`;
  }

  enter = (event: PointerEvent) => {
    const target = event.currentTarget;
    if (event.pointerType === "touch" || !tooltipControl(target)) return;
    this.#hover = target;
    this.frame.requestUpdate();
  };

  leave = (event: PointerEvent) => {
    if (this.#hover !== event.currentTarget) return;
    this.#hover = null;
    this.frame.requestUpdate();
  };

  focus = (event: FocusEvent) => {
    const target = event.currentTarget;
    if (!tooltipControl(target) || !target.matches(":focus-visible")) return;
    this.#focus = target;
    this.frame.requestUpdate();
  };

  blur = (event: FocusEvent) => {
    if (this.#focus !== event.currentTarget) return;
    this.#focus = null;
    this.frame.requestUpdate();
  };

  pointerDown = (event: PointerEvent) => {
    if (this.#hover === event.currentTarget) this.leave(event);
    if (this.#focus === event.currentTarget) {
      this.#focus = null;
      this.frame.requestUpdate();
    }
  };

  dismiss() {
    if (!this.#hover && !this.#focus) return;
    this.#hover = null;
    this.#focus = null;
    this.frame.requestUpdate();
  }
}

function tooltipControl(target: EventTarget | null): target is HTMLElement {
  return target instanceof HTMLElement && target.hasAttribute("data-sidebar-tooltip");
}

/** A fixed label does not move with the scrolled links, so it needs their offset. */
export function trackScroll({ currentTarget }: Event) {
  if (currentTarget instanceof HTMLElement) {
    currentTarget.style.setProperty("--sidebar-scroll-offset", `${currentTarget.scrollTop}px`);
  }
}
