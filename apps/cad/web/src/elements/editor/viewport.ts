import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { fitsScene, type ViewBody } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing, type ReactiveController } from "lit";
import type { OpenDesign } from "../../open/open-design";
import type { CadEditor } from "./editor";
import type { FaceRepair } from "./face-repair";
import type { CadInspection } from "./inspection";
import type { CadMeasure } from "./measure";
import "./viewport.css";

/** Keeps editor placement and the open design's draw snapshots out of the shared viewer. */
export class CadViewport implements ReactiveController {
  #view: ViewportView | undefined;
  #design: OpenDesign | undefined;
  #loading: Promise<void> | undefined;
  #observer: ResizeObserver | undefined;
  #failed = false;
  #hasFit = false;
  #previewFit = false;
  #scene:
    | {
        readonly bodies: readonly ViewBody[];
        readonly sketches: readonly ViewBody[];
        readonly all: readonly ViewBody[];
      }
    | undefined;

  constructor(
    private readonly host: CadEditor,
    private readonly inspection: CadInspection,
    private readonly repair: FaceRepair,
    private readonly measure: CadMeasure,
  ) {
    host.addController(this);
  }

  get view() {
    return this.#view;
  }

  hostUpdated() {
    const { design, runtime } = this.host;
    if (this.#design !== design) {
      this.#design = design;
      this.#hasFit = false;
    }
    if (!design) return;
    if (this.#view) this.#update(this.#view, design);
    else if (runtime && !this.#loading && !this.#failed) this.#load(runtime);
  }

  hostDisconnected() {
    this.#observer?.disconnect();
    this.#observer = undefined;
    this.#loading = undefined;
    this.#view = undefined;
    this.#failed = false;
    this.#hasFit = false;
  }

  #load(runtime: BrowserRuntime) {
    const loading = runtime.place("host", "viewport-view").then(
      (placed) => {
        if (this.#loading !== loading) return;
        // The release loader registered the constructor for this exact publication.
        this.#view = placed as ViewportView;
        this.#view.label = "3D model";
        const region = this.host.querySelector(".cad-editor-view");
        this.#observer = new ResizeObserver(() => {
          this.#insets();
          this.inspection.reframe();
          if (this.host.shaping) this.host.requestUpdate();
        });
        if (region) this.#observer.observe(region);
        this.host.requestUpdate();
      },
      () => {
        if (this.#loading !== loading) return;
        this.#failed = true;
        this.host.requestUpdate();
      },
    );
    this.#loading = loading;
  }

  #insets() {
    if (!this.#view) return;
    const panel =
      this.host.querySelector<HTMLElement>(".cad-editor-extrude-card, .cad-editor-history-card") ??
      this.host.querySelector<HTMLElement>(".cad-editor-panel");
    const left = panel ? panel.offsetLeft + panel.offsetWidth : 0;
    const right = this.host.querySelector<HTMLElement>(".cad-editor-engines, .cad-editor-agent")?.offsetWidth ?? 0;
    if (this.#view.insets.left !== left || (this.#view.insets.right ?? 0) !== right) {
      this.#view.insets = right ? { left, right } : { left };
    }
  }

  #update(view: ViewportView, design: OpenDesign) {
    this.#insets();
    const { shaping, sketching } = this.host;
    const preview = this.host.showingEnginePreview;
    const temporary = shaping || sketching || preview;
    const toolsAllowed = !temporary && !this.host.historyPreview.active;
    const choosingParts = toolsAllowed && !this.repair.phase;
    view.bodies = this.#sceneBodies(this.host.viewBodies, this.#sketches(design, temporary));
    view.tools = toolsAllowed ? this.inspection.tools : undefined;
    view.boxSelection = choosingParts && !this.measure.active;
    view.partContext = choosingParts;
    view.appearance = this.inspection.appearance;
    view.toolPanel = this.measure.panel;
    if (this.#needsFit(view, shaping)) this.#fit(view, design);
  }

  #sketches(design: OpenDesign, modeling: boolean) {
    if (this.host.historyPreview.active) return this.host.historyPreview.sketches;
    return modeling || this.repair.phase ? [] : design.sketches.visible(design.shown.state.design.steps);
  }

  #sceneBodies(bodies: readonly ViewBody[], sketches: readonly ViewBody[]) {
    if (!sketches.length) return bodies;
    if (this.#scene?.bodies === bodies && this.#scene.sketches === sketches) return this.#scene.all;
    const combined = [...bodies, ...sketches];
    const all = fitsScene(combined) ? combined : bodies;
    this.#scene = { bodies, sketches, all };
    return all;
  }

  #needsFit(view: ViewportView, shaping: boolean) {
    if (!shaping) this.#previewFit = false;
    if (!view.bodies.length || (shaping ? this.#previewFit : this.#hasFit)) return false;
    if (shaping) {
      const committed = new Set(this.host.drawing?.bodies.map(({ id }) => id));
      if (view.bodies.every(({ id }) => committed.has(id))) return false;
      this.#previewFit = true;
    } else this.#hasFit = true;
    return true;
  }

  #fit(view: ViewportView, design: OpenDesign) {
    // Fit once for a newly opened design, not again on a rebuild, undo, or progress update.
    void view.updateComplete.then(
      () => {
        if (view === this.#view && design === this.#design) view.fit();
      },
      () => undefined,
    );
  }

  render() {
    const status = this.host.drawing?.status;
    const notice =
      this.#failed || status === "unavailable"
        ? "3D preview is unavailable."
        : status === "too-large"
          ? "This model is too large to show here."
          : status === "invalid"
            ? "The 3D preview could not be updated."
            : "";
    return html`${this.#view ?? nothing}
      ${notice ? html`<p class="cad-editor-viewport-note" role="status">${notice}</p>` : nothing}`;
  }
}
