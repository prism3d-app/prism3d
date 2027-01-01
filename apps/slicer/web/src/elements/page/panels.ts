import type { ViewportView } from "@prism3d/shared/viewport-view";
import type { FillControls } from "./fill-controls";
import type { PlacementControls } from "./placement-controls";
import { orientShortcut, plainKey, takesKeys, turnShortcut } from "./placement-keys";

export type Panel = "plates" | "settings";

const BOTH: readonly Panel[] = ["plates", "settings"];

/** Keep a preferred panel at smaller widths without forgetting the desktop layout. */
export class Panels {
  #layout: readonly Panel[] = BOTH;
  #previous: readonly Panel[] = BOTH;
  #preferred: Panel = "plates";
  small = false;

  shows(panel: Panel) {
    return this.#layout.includes(panel) && (!this.small || this.#layout.length < 2 || this.#preferred === panel);
  }

  toggle(panel: Panel) {
    if (this.shows(panel)) {
      this.#layout = this.small ? [] : this.#layout.filter((open) => open !== panel);
      return;
    }
    this.#preferred = panel;
    this.#layout = this.#layout.includes(panel) ? this.#layout : [...this.#layout, panel];
  }

  toggleAll() {
    if (this.#layout.length) {
      this.#previous = this.#layout;
      this.#layout = [];
    } else this.#layout = this.#previous;
  }
}

export function panelKey(event: KeyboardEvent): Panel | "both" | undefined {
  if (!plainKey(event) || event.repeat) return;
  return takesKeys(event) ? undefined : shortcut(event);
}

type PanelView = { panels: Panels; toggle(panel: Panel | "both"): void };

export function panelOwnsKey(event: KeyboardEvent, fill?: FillControls) {
  if (event.target instanceof Element && event.target.closest("dialog[open]")) return true;
  return fill?.escape(event) === true;
}

export function plateKeys(
  page: HTMLElement,
  view: PanelView | undefined,
  event: KeyboardEvent,
  placement?: PlacementControls,
) {
  if (placement && (turnShortcut(page, event) || orientShortcut(page, event) || placement.key(event))) return;
  if (view) usePanelKey(page, view, event);
}

const panelTargets = { plates: ".slicer-page-panel", settings: ".slicer-page-settings" };

export function viewportInsets(view: ViewportView | undefined, area: HTMLElement | undefined) {
  if (!view || !area) return;
  const box = area.getBoundingClientRect();
  const plates = area.querySelector(panelTargets.plates)?.getBoundingClientRect();
  const left = plates ? Math.max(0, plates.right - box.left) : 0;
  const side = rightPanel(area, box);
  const right = side ? Math.max(0, box.right - side.left) : 0;
  if (left !== view.insets.left || right !== view.insets.right) view.insets = { left, right };
}

function rightPanel(area: HTMLElement, box: DOMRect) {
  const copy = area
    .closest("slicer-page")
    ?.querySelector("dialog[open]:has([data-copy-parts])")
    ?.getBoundingClientRect();
  if (copy && copy.left >= box.left + box.width / 2) return copy;
  return area.querySelector(panelTargets.settings)?.getBoundingClientRect();
}

function focusPanel(page: HTMLElement, panel: Panel) {
  page.querySelector<HTMLElement>(`[data-panel="${panel}"]`)?.focus();
}

export function fitPanels(page: HTMLElement, view: PanelView, small: boolean) {
  view.panels.small = small;
  const focused = page.ownerDocument.activeElement;
  for (const panel of BOTH) {
    if (!view.panels.shows(panel) && focused?.closest(panelTargets[panel])) focusPanel(page, panel);
  }
}

export function usePanelKey(page: HTMLElement, view: PanelView, event: KeyboardEvent) {
  const panel = panelKey(event);
  if (!panel) return;
  event.preventDefault();
  view.toggle(panel);
  const focused = page.ownerDocument.activeElement;
  if (panel !== "both") focusPanel(page, panel);
  else if (focused?.closest(`${panelTargets.plates},${panelTargets.settings}`)) focusPanel(page, "plates");
}

function shortcut(event: KeyboardEvent): Panel | "both" | undefined {
  if (event.shiftKey && event.key.toLowerCase() === "h") return "both";
  if (event.key === "[") return "plates";
  if (event.key === "]") return "settings";
  return undefined;
}
