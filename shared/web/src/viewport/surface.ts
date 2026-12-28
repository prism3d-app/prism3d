import { html, LitElement, nothing, type PropertyValues } from "lit";
import { type Camera, HOME, type Insets, type StandardView } from "./camera";
import { type Bounds, type Marks, NO_MARKS, type ViewBody } from "./geometry";
import { icon } from "./icons";
import type { DragMode } from "./input";
import type { SceneResult } from "./scene";
import { type RenderStatus, Viewport } from "./viewport";
import { compass, viewButtons } from "./views";

export class ViewportView extends LitElement {
  static override properties = {
    bodies: { attribute: false },
    marks: { attribute: false },
    insets: { attribute: false },
    fitBounds: { attribute: false },
    label: { type: String },
  };

  declare bodies: readonly ViewBody[];
  declare marks: Marks;
  declare insets: Insets;
  declare fitBounds: Bounds | undefined;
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
    this.insets = {};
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
      fitBounds: () => this.fitBounds,
      camera: (camera) => {
        this.#camera = camera;
        this.requestUpdate();
      },
      status: (status) => {
        this.#status = status;
        this.requestUpdate();
      },
      moving: (active) => this.#say("viewport-motion", active),
      point: (at) => this.#say("viewport-point", at),
      click: (click) => this.#say("viewport-click", click),
      openViews: () => this.#openViews(),
    });
    if (mounting) this.#view.setInsets(() => this.#fitInsets(canvas));
    if (mounting || changed.has("bodies")) {
      this.#scene = this.#view.setBodies(this.bodies);
      this.requestUpdate();
    }
    if (mounting || changed.has("marks")) this.#view.setMarks(this.marks);
    if (mounting) {
      this.#view.setDragMode(this.#mode);
      this.#view.reset();
    }
  }

  #say(event: string, detail: unknown) {
    this.dispatchEvent(new CustomEvent(event, { bubbles: true, detail }));
  }

  /** The owner chooses when a new model should fit. Ordinary body updates preserve the camera. */
  fit() {
    this.#view?.fit();
  }

  get camera() {
    return this.#camera;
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

  #notice() {
    if (this.#status === "unavailable") return "3D preview is unavailable.";
    if (this.#scene === "invalid") return "This geometry can’t be shown.";
    if (this.#scene === "too-large") return "This model is too large to show here.";
    return "";
  }

  protected override render() {
    const { left = 0, right = 0, top = 0, bottom = 0 } = this.insets;
    const notice = this.#notice();
    const area = `--view-left:${left}px;--view-right:${right}px;--view-top:${top}px;--view-bottom:${bottom}px`;
    return html`
      <div class="viewport-view-area" style=${area}>
        ${compass(this.#camera)}
        ${this.#dock()}
        ${notice ? html`<p class="viewport-view-notice" role="status">${notice}</p>` : nothing}
      </div>
      <div class="viewport-view-chooser-area" style=${area}>
        <div class="viewport-view-chooser" @focusout=${this.#viewBlur} @keydown=${this.#viewKey}>
          <button type="button" class="chip viewport-view-views-button" aria-expanded=${this.#views}
            @click=${() => (this.#views ? this.#closeViews(true) : this.#openViews())}>Views</button>
          ${
            this.#views
              ? html`<div class="viewport-view-options" role="group" aria-label="Standard views">
              ${viewButtons(this.#camera, this.#choose)}
            </div>`
              : nothing
          }
        </div>
      </div>
      <dialog class="viewport-view-dialog" aria-label="View controls">
        <h2 class="viewport-view-heading">View controls</h2>
        <p class="viewport-view-intro">Camera moves never edit the model.</p>
        <dl class="viewport-view-instructions">
          <dt>Mouse</dt><dd class="viewport-view-description">Drag to orbit. Middle-drag to pan. Scroll to zoom.</dd>
          <dt>Trackpad</dt><dd class="viewport-view-description">Drag to orbit. Slide two fingers to pan. Pinch to zoom.</dd>
          <dt>Keyboard</dt><dd class="viewport-view-description">Focus the view. Arrows orbit, Shift + arrows pan, and + / − zoom. V opens Views.</dd>
          <dt>Views and fit</dt><dd class="viewport-view-description">0 resets to 3D. 1 Top, 2 Front, 3 Right, 4 Back, 5 Left, 6 Bottom. Z fits at the current angle.</dd>
        </dl>
        <form method="dialog" class="viewport-view-close">
          <button type="submit" data-action="primary">Close</button>
        </form>
      </dialog>`;
  }
}

export { ViewportView as element };
