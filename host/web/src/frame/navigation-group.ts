import type { LitElement, ReactiveController } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { Destination } from "../../../../shared/web/src/manifest";
import { delayedGroup, GroupHover } from "./group-hover";
import { groupView, type NavigationGroup, type RenderLink } from "./navigation-group-view";
import { narrowViewport } from "./phone-menu";
import type { SidebarTooltips } from "./tooltips";
import "./navigation-group.css";

type NavigationItem = Destination | NavigationGroup;
type Layout = "expanded" | "rail" | "phone";
type Disclosure = "preview" | "open";
type Frame = LitElement & { readonly current: string | null; readonly navigationPath: string };

const groupSelector = ".sidebar-navigation-group";
const triggerSelector = ".sidebar-group-trigger";
const panelSelector = ".sidebar-group-panel";
const isGroup = (item: NavigationItem): item is NavigationGroup => "items" in item;
const closesGroup = (key: string) => key === "Escape" || key === "ArrowLeft";

/** Inline disclosures share the same DOM and tab order as the rail's floating disclosures. */
export class NavigationGroups implements ReactiveController {
  readonly #open = new Map<string, Disclosure>();
  readonly #hover = new GroupHover();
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
    this.#hover.reset();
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
      (item) => (isGroup(item) ? item.id : item.path),
      (item) => (isGroup(item) ? this.#group(navId, item, link) : link(item, { tip: this.#layout === "rail" })),
    );
  }

  #sync(items: readonly NavigationItem[], collapsed: boolean) {
    const { current, navigationPath } = this.frame;
    const layout = this.#viewport?.matches ? "phone" : collapsed ? "rail" : "expanded";
    if (current === this.#current && navigationPath === this.#path && layout === this.#layout) return;
    const active = items.filter(isGroup).find(({ items }) => items.some(({ label }) => label === current));
    this.#hover.reset();
    this.#open.clear();
    this.#layout = layout;
    this.#current = current;
    this.#path = navigationPath;
    this.#activeGroup = active?.id;
    if (layout === "expanded" && active) this.#open.set(active.id, "open");
  }

  #group(navId: string, group: NavigationGroup, link: RenderLink) {
    const { id } = group;
    return groupView(group, {
      panelId: `${navId}-${id}`,
      open: this.#open.has(id),
      active: this.#activeGroup === id,
      rail: this.#layout === "rail",
      tips: this.tips,
      link,
      enter: id === delayedGroup ? (event) => this.#hover.enter(event) : undefined,
      leave: (event) => this.#leave(id, event),
      key: (event) => this.#key(id, event),
      preview: (event) => this.#preview(id, event),
      toggle: (event) => this.#toggle(id, event),
    });
  }

  #preview(id: string, event: PointerEvent) {
    if (event.pointerType !== "mouse" || this.#layout === "phone") return;
    if (id === delayedGroup) this.#hover.open(() => this.#showPreview(id));
    else this.#showPreview(id);
  }

  #showPreview(id: string) {
    if (this.#open.has(id) || (this.#layout === "rail" && this.focusInPanel)) return;
    this.#show(id, "preview");
  }

  #leave(id: string, event: PointerEvent) {
    if (event.pointerType !== "mouse") return;
    const group = this.#groupOf(event.currentTarget);
    if (id === delayedGroup) {
      this.#hover.leave(() => {
        if (this.#open.get(id) === "preview" && group && !this.#focusInPanel(group)) this.#close(id);
      });
      return;
    }
    if (this.#open.get(id) !== "preview") return;
    if (this.#layout === "expanded") this.#show(id, "open");
    else if (!group || !this.#focusInPanel(group)) this.#close(id);
  }

  #toggle(id: string, event: MouseEvent) {
    const trigger = event.currentTarget;
    if (trigger instanceof HTMLElement && this.focusInPanel) trigger.focus();
    if (this.#open.get(id) === "open") this.#close(id);
    else this.#show(id, "open");
  }

  #show(id: string, state: Disclosure) {
    if (id === delayedGroup || this.#layout !== "expanded") this.#hover.cancel();
    if (this.#layout !== "expanded") this.#open.clear();
    this.#open.set(id, state);
    this.frame.requestUpdate();
  }

  #close(id: string) {
    if (id === delayedGroup) this.#hover.cancel();
    if (!this.#open.delete(id)) return;
    this.frame.requestUpdate();
  }

  #key(id: string, event: KeyboardEvent) {
    const trigger = this.#groupOf(event.currentTarget)?.querySelector<HTMLButtonElement>(triggerSelector);
    if (!trigger || event.defaultPrevented) return;
    if (id === delayedGroup && closesGroup(event.key)) this.#hover.cancel();
    if (event.key === "ArrowRight" && event.target === trigger) {
      event.preventDefault();
      this.#focusFirst = trigger;
      this.#show(id, "open");
    } else if (closesGroup(event.key) && this.#open.has(id)) {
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
    const entered = group?.dataset["navigationGroup"];
    for (const [id, state] of this.#open) {
      if (state !== "preview" || id === entered) continue;
      if (id === delayedGroup ? this.#hover.outside : this.#layout === "rail") this.#close(id);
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
    if (this.#layout !== "rail") return false;
    this.#hover.cancel();
    if (!this.#open.size) return false;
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
