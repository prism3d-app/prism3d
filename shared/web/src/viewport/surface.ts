import { html, LitElement, nothing, type PropertyValues } from "lit";
import { NO_APPEARANCE, type ViewAppearance } from "./appearance";
import { type Camera, HOME, type Insets, type StandardView } from "./camera";
import { viewportInputEvents } from "./events";
import { type Bounds, type Marks, NO_MARKS, type ViewBody } from "./geometry";
import { icon } from "./icons";
import type { DragMode } from "./input";
import type { SceneResult } from "./scene";
import { type RenderStatus, Viewport } from "./viewport";
import { compass, viewControlsHelp, viewNotice, viewOptions } from "./views";

export class ViewportView extends LitElement {
  static override properties = {
    bodies: { attribute: false },
    marks: { attribute: false },
    appearance: { attribute: false },
    tools: { attribute: false },
    toolPanel: { attribute: false },
    insets: { attribute: false },
    fitBounds: { attribute: false },
    boxSelection: { type: Boolean, attribute: "box-selection" },
    partContext: { type: Boolean, attribute: "part-context" },
    label: { type: String },
  };

  declare bodies: readonly ViewBody[];
  declare marks: Marks;
  declare appearance: ViewAppearance;
  /** App-owned controls beside Views. The owner keeps their behavior and accessible labels. */
  declare tools: HTMLElement | undefined;
  /** An app-owned card below Views and the adjacent tools. */
  declare toolPanel: HTMLElement | undefined;
  declare insets: Insets;
  declare fitBounds: Bounds | undefined;
  declare boxSelection: boolean;
  declare partContext: boolean;
  declare label: string;
  #view: Viewport | undefined;
  #camera: Camera = HOME;
  #mode: DragMode = "orbit";
  #status: RenderStatus = "ready";
  #scene: SceneResult = "ready";
  #views = false;
  #canvas: HTMLCanvasElement | undefined;

  constructor() {
    super();
    this.bodies = [];
    this.marks = NO_MARKS;
    this.appearance = NO_APPEARANCE;
    this.insets = {};
    this.boxSelection = false;
    this.partContext = false;
    this.label = "3D view";
  }

  override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.requestUpdate();
  }

  override disconnectedCallback() {
    this.#view?.dispose();
    this.#view = undefined;
    this.#views = false;
    this.#canvas?.remove();
    this.#canvas = undefined;
    super.disconnectedCallback();
  }

  protected override updated(changed: PropertyValues) {
    if (!this.isConnected) return;
    const canvas = this.#canvas ?? this.#newCanvas();
    canvas.setAttribute("aria-label", this.label);
    const mounting = !this.#view;
    this.#view ??= new Viewport(canvas, {
      ...viewportInputEvents(this),
      fitBounds: () => this.fitBounds,
      camera: (camera) => {
        this.#camera = camera;
        this.requestUpdate();
        this.dispatchEvent(new CustomEvent("viewport-camera", { bubbles: true, composed: true, detail: camera }));
      },
      status: (status) => {
        this.#status = status;
        this.requestUpdate();
      },
      openViews: () => this.#openViews(),
    });
    this.#view.boxSelection = this.boxSelection;
    this.#view.partContext = this.partContext;
    if (mounting) this.#view.setInsets(() => this.#fitInsets(canvas));
    if (mounting || changed.has("bodies")) {
      this.#scene = this.#view.setBodies(this.bodies);
      this.requestUpdate();
    }
    this.#updatePresentation(this.#view, changed, mounting);
    if (mounting) {
      this.#view.setDragMode(this.#mode);
      this.#view.reset();
    }
  }

  #updatePresentation(view: Viewport, changed: PropertyValues, mounting: boolean) {
    if (mounting || changed.has("marks")) view.setMarks(this.marks);
    if (mounting || changed.has("appearance")) view.setAppearance(this.appearance);
  }

  /** The owner chooses when a new model should fit. Ordinary body updates preserve the camera. */
  fit() {
    this.#view?.fit();
  }

  get camera() {
    return this.#camera;
  }

  get dragMode() {
    return this.#mode;
  }

  /** Undefined until it is on the page. */
  get sight() {
    return this.#view?.sight;
  }

  #newCanvas() {
    const canvas = this.ownerDocument.createElement("canvas");
    canvas.className = "viewport-view-canvas";
    canvas.tabIndex = 0;
    this.prepend(canvas);
    this.#canvas = canvas;
    return canvas;
  }

  #fitInsets(canvas: HTMLCanvasElement): Insets {
    const dock = this.querySelector(".viewport-view-dock");
    if (!dock) return this.insets;
    const bottom = canvas.getBoundingClientRect().bottom - dock.getBoundingClientRect().top;
    return { ...this.insets, bottom: Math.max(this.insets.bottom ?? 0, bottom) };
  }

  #drag(mode: DragMode) {
    this.#mode = mode;
    this.#view?.setDragMode(mode);
    this.requestUpdate();
  }

  #viewsButton() {
    return this.querySelector<HTMLButtonElement>(".viewport-view-views-button");
  }

  #openViews = () => {
    this.#views = true;
    this.requestUpdate();
    void this.updateComplete.then(
      () => {
        if (this.#views && this.isConnected) {
          (
            this.querySelector<HTMLButtonElement>('.viewport-view-option[aria-current="true"]') ??
            this.querySelector<HTMLButtonElement>(".viewport-view-option")
          )?.focus();
        }
      },
      () => this.#closeViews(false),
    );
  };

  #closeViews(focus: boolean) {
    if (!this.#views) return;
    this.#views = false;
    this.requestUpdate();
    if (focus) this.#viewsButton()?.focus();
  }

  #choose = (view: StandardView) => {
    if (view === "3d") this.#view?.reset();
    else this.#view?.setView(view);
    this.#closeViews(true);
  };

  #viewKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      this.#closeViews(true);
    }
    const direction = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!direction || !(event.target instanceof HTMLButtonElement)) return;
    const buttons = [...this.querySelectorAll<HTMLButtonElement>(".viewport-view-option")];
    const index = buttons.indexOf(event.target);
    const next = buttons.at((index + direction + buttons.length) % buttons.length);
    if (next) {
      event.preventDefault();
      next.focus();
    }
  };

  #viewBlur = ({ relatedTarget, currentTarget }: FocusEvent) => {
    if (
      currentTarget instanceof HTMLElement &&
      !(relatedTarget instanceof Node && currentTarget.contains(relatedTarget))
    )
      this.#closeViews(false);
  };

  #dock() {
    return html`<div class="viewport-view-dock" role="group" aria-label="Camera controls">
      <button class="viewport-view-tool" type="button" aria-pressed=${this.#mode === "orbit"}
        @click=${() => this.#drag("orbit")}>${icon("orbit")} Orbit</button>
      <button class="viewport-view-tool" type="button" aria-pressed=${this.#mode === "pan"}
        @click=${() => this.#drag("pan")}>${icon("pan")} Pan</button>
      <button class="viewport-view-tool" type="button" aria-label="Zoom out" title="Zoom out"
        @click=${() => this.#view?.zoom(1 / 1.2)}>${icon("minus")}</button>
      <button class="viewport-view-tool" type="button" aria-label="Zoom in" title="Zoom in"
        @click=${() => this.#view?.zoom(1.2)}>${icon("plus")}</button>
      <button class="viewport-view-tool" type="button" @click=${() => this.#view?.fit()}>${icon("fit")} Fit</button>
      <button class="viewport-view-tool" type="button" @click=${() => this.#view?.reset()}>${icon("reset")} Reset</button>
      <button class="viewport-view-tool" type="button" aria-label="View controls" title="View controls"
        @click=${() => this.querySelector("dialog")?.showModal()}>${icon("help")}</button>
    </div>`;
  }

  protected override render() {
    const { left = 0, right = 0, top = 0, bottom = 0 } = this.insets;
    const notice = viewNotice(this.#status, this.#scene);
    const area = `--view-left:${left}px;--view-right:${right}px;--view-top:${top}px;--view-bottom:${bottom}px`;
    return html`
      <div class="viewport-view-area" style=${area}>
        ${compass(this.#camera)}
        ${this.#dock()}
        ${notice ? html`<p class="viewport-view-notice" role="status">${notice}</p>` : nothing}
      </div>
      <div class="viewport-view-chooser-area" style=${area} ?data-tool-panel=${!!this.toolPanel}>
        <div class="viewport-view-chooser" @focusout=${this.#viewBlur} @keydown=${this.#viewKey}>
          <button type="button" class="chip viewport-view-views-button" aria-expanded=${this.#views}
            @click=${() => (this.#views ? this.#closeViews(true) : this.#openViews())}>Views</button>
          ${this.#views ? viewOptions(this.#camera, this.#choose) : nothing}
        </div>
        ${this.tools ? html`<div class="viewport-view-tools">${this.tools}</div>` : nothing}
        ${this.toolPanel ? html`<div class="viewport-view-tool-panel">${this.toolPanel}</div>` : nothing}
      </div>
      ${viewControlsHelp()}`;
  }
}

export { ViewportView as element };
