import type { BrowserRuntime } from "@prism3d/shared/runtime";
import type { Sight, Transform } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing } from "lit";
import { unionBounds } from "../../../../../../shared/web/src/viewport/geometry";
import { partPicker } from "../../measure/part-picker";
import type { CopyPreview } from "../../open/model-copy";
import type { PlatePreview } from "../../open/preview";
import type { VolumeFit } from "../../open/volume-projection";
import { plateLines } from "../../placement/plate-grid";
import { viewportInsets } from "./panels";
import { PartDrag } from "./part-drag";
import type { PlacementControls } from "./placement-controls";
import { PlacementGizmo } from "./placement-gizmo";
import { PlateMeasure } from "./plate-measure";
import { ViewportFacePick } from "./viewport-face-pick";
import { markOutside, volumeNotice } from "./volume-feedback";

function previewNote(preview: PlatePreview | undefined, failed: boolean) {
  if (preview?.status === "too-large") return "This plate is too large to show in 3D.";
  if (failed || preview?.status === "unavailable") return "3D preview is unavailable.";
  return "";
}

function previewGuides(preview: Extract<PlatePreview, { status: "ready" }>, copy: CopyPreview | undefined) {
  return copy?.bed ? plateLines(copy.bed, copy.bounds) : plateLines(preview.bed, preview.area);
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
  #copy: CopyPreview | undefined;
  #outside: ReadonlySet<string> | undefined;
  #failed = false;

  #sceneChanged(preview: PlatePreview | undefined) {
    if (preview === this.#shown) return false;
    this.#partDrag?.cancel();
    return true;
  }

  #sameDecoration(
    selection: string | undefined,
    correction: Transform | undefined,
    outside: ReadonlySet<string> | undefined,
  ) {
    return (
      selection === this.#renderedSelection && correction === this.#renderedCorrection && outside === this.#outside
    );
  }

  sync(
    runtime: BrowserRuntime,
    area: HTMLElement,
    preview: PlatePreview | undefined,
    update: () => void,
    placement?: PlacementControls,
    copy?: CopyPreview,
    outside?: ReadonlySet<string>,
  ) {
    this.#area = area;
    this.#placement = placement;
    this.#load ??= this.#place(runtime, update);
    if (!this.#view) return;
    viewportInsets(this.#view, area);
    this.#syncDraw(this.#view, preview, copy, outside);
    this.#gizmo?.sync(placement);
    this.#measure?.block(!!placement?.lay.face);
    this.#facePick?.sync(placement, this.#faceScene());
  }

  #faceScene() {
    if (this.#copy || this.#placement?.pending || this.#partDrag?.draft || this.#gizmo?.draft) return;
    return this.#shown?.status === "ready" ? this.#shown : undefined;
  }

  #syncDraw(
    view: ViewportView,
    preview: PlatePreview | undefined,
    copy: CopyPreview | undefined,
    outside: ReadonlySet<string> | undefined,
  ) {
    const selection = this.#placement?.summary?.selectionKey;
    const correction = this.#placement?.pending;
    const changedScene = this.#sceneChanged(preview);
    const draft = copy?.scene === preview ? copy : undefined;
    const changedCopy = draft !== this.#copy;
    if (changedScene || changedCopy || !this.#sameDecoration(selection, correction, outside)) {
      this.#renderedSelection = selection;
      this.#renderedCorrection = correction;
      this.#shown = preview;
      this.#copy = draft;
      this.#outside = outside;
      this.#draw(view, preview, changedScene, changedCopy);
    }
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
          viewportInsets(this.#view, this.#area);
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
    view.bodies = [...bodies, ...(copy?.bodies ?? []), ...previewGuides(preview, copy)];
    view.fitBounds = copy ? unionBounds(preview.area, copy.bounds) : preview.area;
    if (changedCopy || (changedScene && !this.#placement?.summary)) this.#fit(view, preview, copy);
  }

  #placedBodies(preview: Extract<PlatePreview, { status: "ready" }>) {
    const draft = this.#partDrag?.draft ?? this.#gizmo?.draft;
    const bodies = this.#placement?.decorate(preview, draft) ?? preview.bodies;
    if (!this.#partDrag?.active) this.#picker = partPicker(bodies);
    return markOutside(bodies, preview.occurrences, this.#outside);
  }

  #fit(view: ViewportView, preview: PlatePreview, copy: CopyPreview | undefined) {
    void view.updateComplete.then(
      () => {
        if (view === this.#view && preview === this.#shown && copy === this.#copy) view.fit();
      },
      () => undefined,
    );
  }

  render(preview: PlatePreview | undefined, placement?: PlacementControls, fit?: VolumeFit) {
    const notice = previewNote(preview, this.#failed);
    return html`${this.#view ?? nothing}${this.#gizmo?.element ?? nothing}${placement?.panel() ?? nothing}
      ${volumeNotice(fit)}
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
    this.#outside = undefined;
    this.#failed = false;
  }
}
