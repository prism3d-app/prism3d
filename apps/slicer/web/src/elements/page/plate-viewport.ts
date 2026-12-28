import type { BrowserRuntime } from "@prism3d/shared/runtime";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing } from "lit";
import type { PlatePreview } from "../../open/preview";
import { plateLines } from "./grid";
import { PlateMeasure } from "./plate-measure";

/** One placement per visible plate workspace, independent of the retained file session. */
export class PlateViewport {
  #view: ViewportView | undefined;
  #measure: PlateMeasure | undefined;
  #observer: ResizeObserver | undefined;
  #area: HTMLElement | undefined;
  #load: Promise<void> | undefined;
  #shown: PlatePreview | undefined;
  #failed = false;

  sync(runtime: BrowserRuntime, area: HTMLElement, preview: PlatePreview | undefined, update: () => void) {
    this.#area = area;
    if (!this.#load) this.#load = this.#place(runtime, update);
    if (!this.#view) return;
    this.#insets();
    if (preview === this.#shown) return;
    this.#shown = preview;
    this.#draw(this.#view, preview);
  }

  #place(runtime: BrowserRuntime, update: () => void) {
    const request = runtime.place("host", "viewport-view").then(
      (placed) => {
        if (this.#load !== request) return;
        // The manifest loader constructed the element registered for this exact tag.
        const view = placed as ViewportView;
        view.label = "3D plate";
        this.#view = view;
        this.#measure = new PlateMeasure(view);
        this.#observer = new ResizeObserver(() => this.#insets());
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

  #draw(view: ViewportView, preview: PlatePreview | undefined) {
    this.#measure?.show(preview?.status === "ready" ? preview.bodies : undefined);
    if (preview?.status !== "ready") {
      view.bodies = [];
      view.fitBounds = undefined;
      return;
    }
    view.bodies = [...preview.bodies, ...plateLines(preview.bed, preview.area)];
    view.fitBounds = preview.area;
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

  render(preview: PlatePreview | undefined) {
    let notice = "";
    if (preview?.status === "too-large") notice = "This plate is too large to show in 3D.";
    else if (this.#failed || preview?.status === "unavailable") notice = "3D preview is unavailable.";
    return html`${this.#view ?? nothing}
      ${notice ? html`<p class="slicer-page-preview-note" role="status" data-preview=${preview?.status ?? "unavailable"}>${notice}</p>` : nothing}`;
  }

  escape(event: KeyboardEvent) {
    this.#measure?.escape(event);
  }

  disconnect() {
    this.#measure?.dispose();
    this.#measure = undefined;
    this.#observer?.disconnect();
    this.#observer = undefined;
    this.#area = undefined;
    this.#view = undefined;
    this.#load = undefined;
    this.#shown = undefined;
    this.#failed = false;
  }
}
