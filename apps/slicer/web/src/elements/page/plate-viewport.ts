import type { BrowserRuntime } from "@prism3d/shared/runtime";
import type { Transform } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing } from "lit";
import type { PlatePreview } from "../../open/preview";
import { plateLines } from "./grid";
import type { PlacementControls } from "./placement-controls";
import { PlacementGizmo } from "./placement-gizmo";
import { PlateMeasure } from "./plate-measure";

/** One placement per visible plate workspace, independent of the retained file session. */
export class PlateViewport {
  #view: ViewportView | undefined;
  #measure: PlateMeasure | undefined;
  #gizmo: PlacementGizmo | undefined;
  #observer: ResizeObserver | undefined;
  #area: HTMLElement | undefined;
  #load: Promise<void> | undefined;
  #shown: PlatePreview | undefined;
  #placement: PlacementControls | undefined;
  #renderedSelection: string | undefined;
  #renderedCorrection: Transform | undefined;
  #failed = false;

  sync(
    runtime: BrowserRuntime,
    area: HTMLElement,
    preview: PlatePreview | undefined,
    update: () => void,
    placement?: PlacementControls,
  ) {
    this.#area = area;
    this.#placement = placement;
    if (!this.#load) this.#load = this.#place(runtime, update);
    if (!this.#view) return;
    this.#insets();
    const selection = placement?.summary?.selectionKey;
    const correction = placement?.pending;
    const changedScene = preview !== this.#shown;
    if (changedScene || selection !== this.#renderedSelection || correction !== this.#renderedCorrection) {
      this.#renderedSelection = selection;
      this.#renderedCorrection = correction;
      this.#shown = preview;
      this.#draw(this.#view, preview, changedScene);
    }
    this.#gizmo?.sync(placement);
  }

  #place(runtime: BrowserRuntime, update: () => void) {
    const request = runtime.place("host", "viewport-view").then(
      (placed) => {
        if (this.#load !== request) return;
        // The manifest loader constructed the element registered for this exact tag.
        const view = placed as ViewportView;
        view.label = "3D plate";
        this.#view = view;
        this.#gizmo = new PlacementGizmo(view, () => this.#draw(view, this.#shown, false));
        this.#measure = new PlateMeasure(view, this.#gizmo.paint);
        view.addEventListener("viewport-click", this.#pick);
        view.addEventListener("keydown", this.#key, true);
        this.#observer = new ResizeObserver(() => {
          this.#insets();
          this.#gizmo?.paint();
        });
        if (this.#area) this.#observer.observe(this.#area);
        update();
      },
      () => {
        if (this.#load !== request) return;
        this.#failed = true;
        update();
      },
    );
    return request;
  }

  #pick = ({ detail }: HTMLElementEventMap["viewport-click"]) => {
    const sight = this.#view?.sight;
    const measure = this.#measure;
    if (!sight || !measure?.canPickBody || measure.active || detail.count > 1) return;
    this.#placement?.pick(measure.pickBody(sight, detail)?.id, detail.isShift);
  };

  #key = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLCanvasElement && !this.#measure?.active) {
      this.escape(event);
      this.#placement?.key(event);
    }
  };

  #draw(view: ViewportView, preview: PlatePreview | undefined, changedScene: boolean) {
    if (changedScene) this.#measure?.show(preview?.status === "ready" ? preview.bodies : undefined);
    if (preview?.status !== "ready") {
      view.bodies = [];
      view.fitBounds = undefined;
      return;
    }
    const bodies = this.#placement?.decorate(preview, this.#gizmo?.draft) ?? preview.bodies;
    view.bodies = [...bodies, ...plateLines(preview.bed, preview.area)];
    view.fitBounds = preview.area;
    if (!changedScene || this.#placement?.summary) return;
    void view.updateComplete.then(
      () => {
        if (view === this.#view && preview === this.#shown) view.fit();
      },
      () => undefined,
    );
  }

  #insets() {
    const view = this.#view;
    const area = this.#area;
    if (!area || !view) return;
    const box = area.getBoundingClientRect();
    const plates = area.querySelector(".slicer-page-panel")?.getBoundingClientRect();
    const settings = area.querySelector(".slicer-page-settings")?.getBoundingClientRect();
    const left = plates ? Math.max(0, plates.right - box.left) : 0;
    const right = settings ? Math.max(0, box.right - settings.left) : 0;
    if (left !== view.insets.left || right !== view.insets.right) view.insets = { left, right };
  }

  render(preview: PlatePreview | undefined, placement?: PlacementControls) {
    let notice = "";
    if (preview?.status === "too-large") notice = "This plate is too large to show in 3D.";
    else if (this.#failed || preview?.status === "unavailable") notice = "3D preview is unavailable.";
    return html`${this.#view ?? nothing}${this.#gizmo?.element ?? nothing}${placement?.panel() ?? nothing}
      ${notice ? html`<p class="slicer-page-preview-note" role="status" data-preview=${preview?.status ?? "unavailable"}>${notice}</p>` : nothing}`;
  }

  escape(event: KeyboardEvent) {
    this.#measure?.escape(event);
    this.cancelDrag(event);
  }

  cancelDrag = (event: KeyboardEvent) => {
    if (event.key === "Escape" && this.#gizmo?.cancel()) {
      event.preventDefault();
      this.#gizmo.paint();
    }
  };

  disconnect() {
    this.#view?.removeEventListener("viewport-click", this.#pick);
    this.#view?.removeEventListener("keydown", this.#key, true);
    this.#measure?.dispose();
    this.#measure = undefined;
    this.#gizmo?.dispose();
    this.#gizmo = undefined;
    this.#observer?.disconnect();
    this.#observer = undefined;
    this.#area = undefined;
    this.#view = undefined;
    this.#load = undefined;
    this.#shown = undefined;
    this.#placement = undefined;
    this.#renderedSelection = undefined;
    this.#renderedCorrection = undefined;
    this.#failed = false;
  }
}
