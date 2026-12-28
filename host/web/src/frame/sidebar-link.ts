import { html, type LitElement, nothing } from "lit";
import type { Destination } from "../../../../shared/web/src/manifest";
import { appHref } from "../app-path";
import { destinationIcons, sidebarIcon } from "./icons";
import type { SidebarTooltips } from "./tooltips";

export interface SidebarLinkOptions {
  readonly tip?: boolean;
  readonly phoneOnly?: boolean;
  readonly icon?: string;
}

export function isDesktopOnly(item: Destination) {
  return "desktopOnly" in item && item.desktopOnly === true;
}

export function sidebarLink(
  item: Destination,
  frame: LitElement & { readonly current: string | null },
  tips: SidebarTooltips,
  select: () => void,
  options?: SidebarLinkOptions,
) {
  const { path, label } = item;
  const { tip = false, phoneOnly = false, icon = destinationIcons[path] } = options ?? {};
  return html`
    <a class=${phoneOnly ? "sidebar-link sidebar-menu-only" : "sidebar-link"}
      href=${appHref(path, frame.ownerDocument)} aria-label=${label} data-sidebar-tooltip=${tip ? path : nothing}
      aria-current=${label === frame.current ? "page" : nothing} data-destination=${label}
      ?data-desktop-only=${isDesktopOnly(item)}
      @click=${select} @pointerenter=${tips.enter} @pointerleave=${tips.leave}
      @focus=${tips.focus} @blur=${tips.blur} @pointerdown=${tips.pointerDown}>
      ${icon ? sidebarIcon(icon) : nothing}<span class="sidebar-link-label">${label}</span>
      ${tip ? tips.label(path, label) : nothing}
    </a>`;
}

export function sidebarWidthButton(collapsed: boolean, tips: SidebarTooltips, toggle: (event: MouseEvent) => void) {
  const [label, chevron] = collapsed
    ? ["Expand sidebar", "m3.5-10 2.5 2.5-2.5 2.5"]
    : ["Collapse sidebar", "m5.5-10-2.5 2.5 2.5 2.5"];
  return html`
    <button class="sidebar-width-button" type="button" aria-label=${label} data-sidebar-tooltip="width" @click=${toggle}
      @pointerenter=${tips.enter} @pointerleave=${tips.leave} @focus=${tips.focus}
      @blur=${tips.blur} @pointerdown=${tips.pointerDown}>
      ${sidebarIcon(`M4 2.5h12A1.5 1.5 0 0 1 17.5 4v12a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 16V4A1.5 1.5 0 0 1 4 2.5ZM7.5 2.5v15 ${chevron}`)}
      <span class="sidebar-link-label">${label}</span>${collapsed ? tips.label("width", label) : nothing}
    </button>`;
}
