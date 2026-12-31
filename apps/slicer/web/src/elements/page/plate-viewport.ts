import type { BrowserRuntime } from "@prism3d/shared/runtime";
import type { Sight, Transform } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing } from "lit";
import { unionBounds } from "../../../../../../shared/web/src/viewport/geometry";
import { partPicker } from "../../measure/part-picker";
import type { CopyDraft } from "../../open/model-copy";
import type { PlatePreview } from "../../open/preview";
import { plateLines } from "./grid";
import { PartDrag } from "./part-drag";
import type { PlacementControls } from "./placement-controls";
import { PlacementGizmo } from "./placement-gizmo";
import { PlateMeasure } from "./plate-measure";
import { ViewportFacePick } from "./viewport-face-pick";

function rightPanel(area: HTMLElement, box: DOMRect) {
  const copy = area
    .closest("slicer-page")
    ?.querySelector("dialog[open]:has([data-copy-parts])")
    ?.getBoundingClientRect();
  if (copy && copy.left >= box.left + box.width / 2) return copy;
  return area.querySelector(".slicer-page-settings")?.getBoundingClientRect();
}

/** One placement per visible plate workspace, independent of the retained file session. */
export class PlateViewport {
  #view: ViewportView | undefined;
  #measure: PlateMeasure | undefined;
  #gizmo: PlacementGizmo | undefined;
  #partDrag: PartDrag | undefined;
  #facePick: ViewportFacePick | undefined;
  #picker: ReturnType<typeof partPicker> | undefined;
  #observer: ResizeObserver | undefined;
  #area: HTMLElement | undefined;
  #load: Promise<void> | undefined;
  #shown: PlatePreview | undefined;
  #placement: PlacementControls | undefined;
  #renderedSelection: string | undefined;
  #renderedCorrection: Transform | undefined;
  #copy: CopyDraft | undefined;
  #failed = false;

  #sceneChanged(preview: PlatePreview | undefined) {
    if (preview === this.#shown) return false;
    this.#partDrag?.cancel();
    return true;
  }

  sync(
    runtime: BrowserRuntime,
    area: HTMLElement,
    preview: PlatePreview | undefined,
    update: () => void,
    placement?: PlacementControls,
    copy?: CopyDraft,
  ) {
    this.#area = area;
    this.#placement = placement;
    if (!this.#load) this.#load = this.#place(runtime, update);
    if (!this.#view) return;
    this.#insets();
    const selection = placement?.summary?.selectionKey;
    const correction = placement?.pending;
    const changedScene = this.#sceneChanged(preview);
    const draft = copy?.scene === preview ? copy : undefined;
    const changedCopy = draft !== this.#copy;
    if (
      changedScene ||
      changedCopy ||
      selection !== this.#renderedSelection ||
      correction !== this.#renderedCorrection
    ) {
      this.#renderedSelection = selection;
      this.#renderedCorrection = correction;
      this.#shown = preview;
      this.#copy = draft;
      this.#draw(this.#view, preview, changedScene, changedCopy);
    }
    this.#gizmo?.sync(placement);
    this.#measure?.block(!!placement?.lay.face);
    this.#facePick?.sync(placement, this.#faceScene());
  }

  #faceScene() {
    if (this.#copy || this.#placement?.pending || this.#partDrag?.draft || this.#gizmo?.draft) return;
    return this.#shown?.status === "ready" ? this.#shown : undefined;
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
        this.#measure = new PlateMeasure(view, this.#measureChanged);
        this.#facePick = new ViewportFacePick(view);
        this.#partDrag = new PartDrag(view, {
          hit: (sight, [x, y]) => this.#draggable(sight, x, y),
          select: (body) => this.#placement?.pick(body, false),
          begin: (body) => this.#placement?.beginDrag(body),
          redraw: () => this.#draw(view, this.#shown, false),
        });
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
    if (!sight || !this.#picker || this.#measure?.active || detail.count > 1) return;
    if (this.#facePick?.pick(sight, detail)) return;
    this.#placement?.pick(this.#picker(sight, detail)?.id, detail.isShift);
  };

  #draggable(sight: Sight, x: number, y: number) {
    if (this.#measure?.active || this.#placement?.lay.face) return;
    const id = this.#picker?.(sight, { x, y })?.id;
    return this.#placement?.partAt(id) ? id : undefined;
  }

  #measureChanged = () => {
    if (this.#measure?.active) this.#partDrag?.cancel();
    this.#gizmo?.paint();
  };

  #key = (event: KeyboardEvent) => {
    if (this.#partDrag?.active) {
      this.cancelDrag(event);
      event.preventDefault();
      return;
    }
    if (event.target instanceof HTMLCanvasElement && !this.#measure?.active) {
      this.escape(event);
      this.#facePick?.key(event);
      this.#placement?.key(event);
    }
  };

  #draw(view: ViewportView, preview: PlatePreview | undefined, changedScene: boolean, changedCopy = false) {
    if (changedScene) this.#measure?.show(preview?.status === "ready" ? preview.bodies : undefined);
    if (preview?.status !== "ready") {
      view.bodies = [];
      view.fitBounds = undefined;
      this.#picker = undefined;
      return;
    }
    const bodies = this.#placedBodies(preview);
    const copy = this.#copy;
    view.bodies = [...bodies, ...(copy?.bodies ?? []), ...plateLines(preview.bed, preview.area)];
    view.fitBounds = copy ? unionBounds(preview.area, copy.bounds) : preview.area;
    if (changedCopy || (changedScene && !this.#placement?.summary)) this.#fit(view, preview, copy);
  }

  #placedBodies(preview: Extract<PlatePreview, { status: "ready" }>) {
    const draft = this.#partDrag?.draft ?? this.#gizmo?.draft;
    const bodies = this.#placement?.decorate(preview, draft) ?? preview.bodies;
    if (!this.#partDrag?.active) this.#picker = partPicker(bodies);
    return bodies;
  }

  #fit(view: ViewportView, preview: PlatePreview, copy: CopyDraft | undefined) {
    void view.updateComplete.then(
      () => {
        if (view === this.#view && preview === this.#shown && copy === this.#copy) view.fit();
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
    const left = plates ? Math.max(0, plates.right - box.left) : 0;
    const side = rightPanel(area, box);
    const right = side ? Math.max(0, box.right - side.left) : 0;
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
    if (event.key === "Escape" && (this.#partDrag?.cancel() || this.#gizmo?.cancel())) {
      event.preventDefault();
      this.#gizmo?.paint();
    }
  };

  disconnect() {
    this.#view?.removeEventListener("viewport-click", this.#pick);
    this.#view?.removeEventListener("keydown", this.#key, true);
    this.#measure?.dispose();
    this.#measure = undefined;
    this.#partDrag?.dispose();
    this.#partDrag = undefined;
    this.#facePick?.dispose();
    this.#facePick = undefined;
    this.#picker = undefined;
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
    this.#copy = undefined;
    this.#failed = false;
  }
}
