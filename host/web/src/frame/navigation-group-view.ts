import { html, nothing, type TemplateResult } from "lit";
import type { Destination } from "../../../../shared/web/src/manifest";
import { navigationGroupIcon } from "./icons";
import { isDesktopOnly } from "./sidebar-link";
import type { SidebarTooltips } from "./tooltips";

export interface NavigationGroup {
  readonly id: string;
  readonly label: string;
  readonly items: readonly Destination[];
}

export type RenderLink = (destination: Destination, options?: { readonly tip?: boolean }) => TemplateResult;

interface GroupView {
  panelId: string;
  open: boolean;
  active: boolean;
  rail: boolean;
  tips: SidebarTooltips;
  link: RenderLink;
  enter?: ((event: PointerEvent) => void) | undefined;
  leave: (event: PointerEvent) => void;
  key: (event: KeyboardEvent) => void;
  preview: (event: PointerEvent) => void;
  toggle: (event: MouseEvent) => void;
}

export function groupView({ id, label, items }: NavigationGroup, view: GroupView) {
  const { panelId, open, active, rail, tips, link } = view;
  return html`<div class="sidebar-navigation-group" data-navigation-group=${id} ?data-desktop-only=${items.every(isDesktopOnly)}
    @pointerenter=${view.enter} @pointerleave=${view.leave} @keydown=${view.key}>
    <button type="button" class="sidebar-link sidebar-group-trigger" aria-label=${label}
      aria-expanded=${open} aria-controls=${panelId} ?data-current-group=${active}
      data-sidebar-tooltip=${rail ? panelId : nothing}
      @pointerenter=${view.preview} @click=${view.toggle}
      @focus=${tips.focus} @blur=${tips.blur} @pointerdown=${tips.pointerDown}>
      ${navigationGroupIcon(id)}<span class="sidebar-group-label">${label}</span>
      ${rail && !open ? tips.label(panelId, label) : nothing}
    </button>
    <div id=${panelId} class="sidebar-group-panel" ?hidden=${!open}>
      <div class="sidebar-group-links">${items.map((item) => link(item))}</div>
    </div>
  </div>`;
}
