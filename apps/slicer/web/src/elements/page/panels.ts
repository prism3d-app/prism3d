import type { ViewportView } from "@prism3d/shared/viewport-view";
import type { FillControls } from "./fill-controls";
import type { PlacementControls } from "./placement-controls";
import { orientShortcut, plainKey, takesKeys, turnShortcut } from "./placement-keys";

export type Panel = "plates" | "setup";
export type Height = "collapsed" | "standard" | "full";

/** The navigator borrows Setup's place without changing the user's Setup preference. */
export class Panels {
  #setup = true;
  #navigator = false;
  #hidden = false;
  #height: Height = "standard";
  #previous: Exclude<Height, "full"> = "standard";
  #focus: string | undefined;

  constructor(private readonly update: () => void) {}

  get height() {
    return this.#hidden ? "collapsed" : this.#height;
  }

  get left() {
    if (this.#hidden) return undefined;
    return this.#navigator ? "plates" : this.#setup ? "setup" : undefined;
  }

  resize = (height: Height) => {
    if (height === "full" && this.height !== "full") this.#previous = this.height;
    this.#hidden = false;
    this.#height = height;
    this.#focus = height === "full" ? "[data-return-model]" : `[data-height="${height}"]`;
    this.update();
  };

  returnToModel = () => this.resize(this.#previous);

  toggle = (panel: Panel | "both") => {
    if (panel === "both") {
      this.#hidden = !this.#hidden;
      this.#focus = '[data-panel="setup"]';
    } else {
      const open = this.left !== panel;
      this.#navigator = panel === "plates" && open;
      if (panel === "setup") this.#setup = open;
      this.#hidden = false;
      this.#focus = this.#navigator ? "[data-find-part]" : `[data-panel="${panel}"]`;
    }
    this.update();
  };

  updated(page: HTMLElement) {
    if (this.#focus) page.querySelector<HTMLElement>(this.#focus)?.focus();
    this.#focus = undefined;
  }

  escape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return false;
    if (this.height === "full") this.returnToModel();
    else if (
      this.left === "plates" &&
      event.target instanceof Element &&
      event.target.closest('.slicer-page-panel, [data-panel="plates"]')
    )
      this.toggle("plates");
    else return false;
    event.preventDefault();
    return true;
  }
}

export function panelKey(event: KeyboardEvent): Panel | "both" | undefined {
  if (!plainKey(event) || event.repeat) return;
  return takesKeys(event) ? undefined : shortcut(event);
}

export function panelOwnsKey(event: KeyboardEvent, fill?: FillControls) {
  if (event.target instanceof Element && event.target.closest("dialog[open]")) return true;
  return fill?.escape(event) === true;
}

export function plateKeys(
  page: HTMLElement,
  view: { panels: Panels } | undefined,
  event: KeyboardEvent,
  placement?: PlacementControls,
) {
  if (event.isComposing || view?.panels.height === "full") return;
  if (placement && placementKey(page, event, placement)) return;
  const panel = panelKey(event);
  if (view && panel) {
    event.preventDefault();
    view.panels.toggle(panel);
  }
}

function placementKey(page: HTMLElement, event: KeyboardEvent, placement: PlacementControls) {
  return turnShortcut(page, event) || orientShortcut(page, event) || placement.key(event);
}

export function viewportInsets(view: ViewportView | undefined, area: HTMLElement | undefined) {
  if (!view || !area) return;
  const { left, right, top } = controlInsets(area);
  if (left !== view.insets.left || right !== view.insets.right || top !== view.insets.top)
    view.insets = { left, right, top };
}

function controlInsets(area: HTMLElement) {
  const box = area.getBoundingClientRect();
  const plates = area.querySelector(".slicer-page-panel")?.getBoundingClientRect();
  const left = plates ? Math.max(0, plates.right - box.left) : 0;
  const side = rightPanel(area, box);
  const right = side ? Math.max(0, box.right - side.left) : 0;
  const switcher = area.querySelector(".slicer-page-switcher")?.getBoundingClientRect();
  const top = switcher ? switcher.bottom - box.top : 0;
  return { left, right, top };
}

function rightPanel(area: HTMLElement, box: DOMRect) {
  const copy = area
    .closest("slicer-page")
    ?.querySelector("dialog[open]:has([data-copy-parts])")
    ?.getBoundingClientRect();
  return copy && copy.left >= box.left + box.width / 2 ? copy : undefined;
}

function shortcut(event: KeyboardEvent): Panel | "both" | undefined {
  if (event.shiftKey && event.key.toLowerCase() === "h") return "both";
  if (event.key === "[") return "plates";
  if (event.key === "]") return "setup";
  return undefined;
}
