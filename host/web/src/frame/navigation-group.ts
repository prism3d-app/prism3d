import { html, type LitElement, nothing, type ReactiveController, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { Destination } from "../../../../shared/web/src/manifest";
import { navigationGroupIcon } from "./icons";
import { narrowViewport } from "./phone-menu";
import { isDesktopOnly } from "./sidebar-link";
import type { SidebarTooltips } from "./tooltips";
import "./navigation-group.css";

interface NavigationGroup {
  readonly id: string;
  readonly label: string;
  readonly items: readonly Destination[];
}

type NavigationItem = Destination | NavigationGroup;
type Layout = "expanded" | "rail" | "phone";
type Disclosure = "preview" | "open";
type RenderLink = (destination: Destination, options?: { readonly tip?: boolean }) => TemplateResult;
type Frame = LitElement & { readonly current: string | null; readonly navigationPath: string };

const groupSelector = ".sidebar-navigation-group";
const triggerSelector = ".sidebar-group-trigger";
const panelSelector = ".sidebar-group-panel";

/** Inline disclosures share the same DOM and tab order as the rail's floating disclosures. */
export class NavigationGroups implements ReactiveController {
  readonly #open = new Map<string, Disclosure>();
  #viewport: MediaQueryList | undefined;
  #layout: Layout = "expanded";
  #current: string | null = null;
  #path = "";
  #activeGroup: string | undefined;
  #focusFirst: HTMLButtonElement | null = null;
  #lastFocused: HTMLElement | null = null;

  constructor(
    private readonly frame: Frame,
    private readonly tips: SidebarTooltips,
  ) {
    frame.addController(this);
  }

  hostConnected() {
    const { ownerDocument: page } = this.frame;
    this.#viewport = page.defaultView?.matchMedia(narrowViewport);
    this.#viewport?.addEventListener("change", this.#viewportChanged);
    page.defaultView?.addEventListener("resize", this.placeFlyout);
    page.addEventListener("focusin", this.#focusIn);
    page.addEventListener("click", this.#outsideClick);
  }

  hostDisconnected() {
    const { ownerDocument: page } = this.frame;
    this.#viewport?.removeEventListener("change", this.#viewportChanged);
    page.defaultView?.removeEventListener("resize", this.placeFlyout);
    page.removeEventListener("focusin", this.#focusIn);
    page.removeEventListener("click", this.#outsideClick);
    this.#lastFocused = null;
    this.reset();
  }

  hostUpdated() {
    this.placeFlyout();
    const trigger = this.#focusFirst;
    this.#focusFirst = null;
    if (!trigger || this.frame.ownerDocument.activeElement !== trigger) return;
    const panel = trigger.nextElementSibling;
    if (!(panel instanceof HTMLElement) || panel.hidden) return;
    panel.querySelector<HTMLAnchorElement>(this.#layout === "phone" ? "a:not([data-desktop-only])" : "a")?.focus();
  }

  reset() {
    this.#open.clear();
    this.#focusFirst = null;
    this.#current = null;
    this.#path = "";
    this.#activeGroup = undefined;
  }

  menuClosed = () => {
    if (this.#layout === "phone") this.reset();
  };

  get focusInPanel() {
    const focused = this.#groupOf(this.frame.ownerDocument.activeElement);
    return focused !== null && this.#focusInPanel(focused);
  }

  primary(navId: string, items: readonly NavigationItem[], collapsed: boolean, link: RenderLink) {
    this.#sync(items, collapsed);
    return repeat(
      items,
      (item) => ("items" in item ? item.id : item.path),
      (item) => ("items" in item ? this.#group(navId, item, link) : link(item, { tip: this.#layout === "rail" })),
    );
  }

  #sync(items: readonly NavigationItem[], collapsed: boolean) {
    const { current, navigationPath } = this.frame;
    const layout = this.#viewport?.matches ? "phone" : collapsed ? "rail" : "expanded";
    const active = items.find((item) => "items" in item && item.items.some(({ label }) => label === current));
    const group = active && "items" in active ? active.id : undefined;
    const pageChanged = current !== this.#current || navigationPath !== this.#path || group !== this.#activeGroup;
    if (!pageChanged && layout === this.#layout) return;
    this.#open.clear();
    this.#layout = layout;
    this.#current = current;
    this.#path = navigationPath;
    this.#activeGroup = group;
    if (layout === "expanded" && group !== undefined) this.#open.set(group, "open");
  }

  #group(navId: string, { id, label, items }: NavigationGroup, link: RenderLink) {
    const panelId = `${navId}-${id}`;
    const open = this.#open.has(id);
    const tip = this.#layout === "rail";
    const { tips } = this;
    return html`
      <div class="sidebar-navigation-group" data-navigation-group=${id} ?data-desktop-only=${items.every(isDesktopOnly)}
        @pointerleave=${(event: PointerEvent) => this.#leave(id, event)}
        @keydown=${(event: KeyboardEvent) => this.#key(id, event)}>
        <button type="button" class="sidebar-link sidebar-group-trigger" aria-label=${label}
          aria-expanded=${open} aria-controls=${panelId} ?data-current-group=${this.#activeGroup === id}
          data-sidebar-tooltip=${tip ? panelId : nothing}
          @pointerenter=${(event: PointerEvent) => this.#preview(id, event)}
          @click=${(event: MouseEvent) => this.#toggle(id, event)}
          @focus=${tips.focus} @blur=${tips.blur} @pointerdown=${tips.pointerDown}>
          ${navigationGroupIcon(id)}<span class="sidebar-group-label">${label}</span>
          ${tip && !open ? tips.label(panelId, label) : nothing}
        </button>
        <div id=${panelId} class="sidebar-group-panel" ?hidden=${!open}>
          <div class="sidebar-group-links">${items.map((item) => link(item))}</div>
        </div>
      </div>`;
  }

  #preview(id: string, event: PointerEvent) {
    if (event.pointerType !== "mouse" || this.#layout === "phone" || this.#open.has(id)) return;
    if (this.#layout === "rail" && this.focusInPanel) return;
    this.#show(id, "preview");
  }

  #leave(id: string, event: PointerEvent) {
    if (event.pointerType !== "mouse" || this.#open.get(id) !== "preview") return;
    if (this.#layout === "expanded") this.#show(id, "open");
    else if (!(event.currentTarget instanceof HTMLElement) || !this.#focusInPanel(event.currentTarget)) this.#close(id);
  }

  #toggle(id: string, event: MouseEvent) {
    const trigger = event.currentTarget;
    if (trigger instanceof HTMLElement && this.focusInPanel) trigger.focus();
    if (this.#open.get(id) === "open") this.#close(id);
    else this.#show(id, "open");
  }

  #show(id: string, state: Disclosure) {
    if (this.#layout !== "expanded") this.#open.clear();
    this.#open.set(id, state);
    this.frame.requestUpdate();
  }

  #close(id: string) {
    if (!this.#open.delete(id)) return;
    this.frame.requestUpdate();
  }

  #key(id: string, event: KeyboardEvent) {
    const trigger =
      event.currentTarget instanceof HTMLElement
        ? event.currentTarget.querySelector<HTMLButtonElement>(triggerSelector)
        : null;
    if (!trigger || event.defaultPrevented) return;
    if (event.key === "ArrowRight" && event.target === trigger) {
      event.preventDefault();
      this.#focusFirst = trigger;
      this.#show(id, "open");
    } else if ((event.key === "Escape" || event.key === "ArrowLeft") && this.#open.has(id)) {
      event.preventDefault();
      this.#close(id);
      trigger.focus();
    }
  }

  placeFlyout = () => {
    if (this.#layout !== "rail") return;
    const trigger = this.frame.querySelector<HTMLButtonElement>(
      `:scope > .sidebar ${triggerSelector}[aria-expanded="true"]`,
    );
    const panel = trigger?.nextElementSibling;
    if (!trigger || !(panel instanceof HTMLElement)) return;
    panel.style.setProperty("--sidebar-group-top", `${trigger.getBoundingClientRect().top}px`);
    panel.style.setProperty("--sidebar-group-height", `${panel.offsetHeight}px`);
  };

  #groupOf(target: EventTarget | null) {
    if (!(target instanceof Element)) return null;
    const group = target.closest<HTMLElement>(groupSelector);
    return group && this.frame.contains(group) ? group : null;
  }

  #focusInPanel(group: HTMLElement) {
    return group.querySelector(panelSelector)?.contains(this.frame.ownerDocument.activeElement);
  }

  #focusIn = (event: FocusEvent) => {
    const group = this.#groupOf(event.target);
    this.#lastFocused = group;
    if (this.#layout !== "rail") return;
    for (const [id, state] of this.#open) {
      if (state === "preview" && id !== group?.dataset["navigationGroup"]) this.#close(id);
    }
  };

  #outsideClick = (event: MouseEvent) => {
    // A modal can receive clicks while resolving an attempted navigation, without dismissing its source.
    if (event.composedPath().some((node) => node instanceof HTMLDialogElement)) return;
    const group = this.#groupOf(event.target);
    if (!group) this.#lastFocused = null;
    if (!this.#open.has(group?.dataset["navigationGroup"] ?? "")) this.dismissRail();
  };

  dismissRail() {
    if (this.#layout !== "rail" || !this.#open.size) return false;
    const focused = this.#groupOf(this.frame.ownerDocument.activeElement);
    if (focused && this.#focusInPanel(focused)) focused.querySelector<HTMLButtonElement>(triggerSelector)?.focus();
    this.#open.clear();
    this.frame.requestUpdate();
    return true;
  }

  #viewportChanged = () => {
    const { activeElement, body } = this.frame.ownerDocument;
    // The breakpoint can hide the focused control before the media-query callback.
    const group = activeElement === body ? this.#lastFocused : this.#groupOf(activeElement);
    if (group) {
      const replacement = this.#viewport?.matches
        ? this.frame.querySelector<HTMLButtonElement>(":scope > .sidebar .sidebar-menu-button")
        : group.querySelector<HTMLButtonElement>(triggerSelector);
      replacement?.focus({ preventScroll: true });
    }
    this.frame.requestUpdate();
  };
}
