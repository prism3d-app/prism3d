import { NO_APPEARANCE, type ViewAppearance } from "./appearance";
import {
  type Camera,
  fit,
  HOME,
  type Insets,
  orbit,
  pan,
  type StandardView,
  sightOf,
  standardView,
  zoom,
} from "./camera";
import type { ViewportInputEvents } from "./events";
import { type Bounds, type Marks, NO_MARKS, type ViewBody } from "./geometry";
import { type DragMode, ViewportInput } from "./input";
import { type Renderer, startRenderer } from "./render";
import { Scene } from "./scene";

export type RenderStatus = "ready" | "unavailable";

interface ViewportEvents extends Partial<ViewportInputEvents> {
  readonly status?: (status: RenderStatus) => void;
  readonly camera?: (camera: Camera) => void;
  readonly openViews?: () => void;
  readonly fitBounds?: () => Bounds | undefined;
}

const MAX_CANVAS_PIXELS = 4 * 1024 * 1024;

function sizeBuffer(canvas: HTMLCanvasElement, width: number, height: number) {
  const ratio = Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_CANVAS_PIXELS / (width * height)));
  const pixelsWide = Math.max(1, Math.round(width * ratio));
  const pixelsHigh = Math.max(1, Math.round(height * ratio));
  if (canvas.width !== pixelsWide) canvas.width = pixelsWide;
  if (canvas.height !== pixelsHigh) canvas.height = pixelsHigh;
}

/** One focusable canvas, owned and sized by the placing element. Use a fresh canvas on remount. */
export class Viewport {
  readonly #scene = new Scene();
  readonly #observer;
  readonly #listeners = new AbortController();
  readonly #input: ViewportInput;
  #renderer: Renderer | null = null;
  #camera = HOME;
  #marks = NO_MARKS;
  #appearance = NO_APPEARANCE;
  #insets: Insets | (() => Insets) = {};
  #frame: number | undefined;
  #needsUpload = true;
  #pendingFit: (() => void) | undefined;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly events: ViewportEvents = {},
  ) {
    const { signal } = this.#listeners;
    canvas.addEventListener("webglcontextlost", this.#lost, { signal });
    canvas.addEventListener("webglcontextrestored", this.#restore, { signal });
    this.#input = new ViewportInput(canvas, {
      orbit: (x, y) => this.#move(orbit(this.#camera, x, y)),
      pan: (x, y) => this.#move(pan(this.#camera, x, y)),
      zoom: (factor) => this.zoom(factor),
      view: (view) => this.setView(view),
      fit: () => this.fit(),
      reset: () => this.reset(),
      openViews: () => {
        this.events.openViews?.();
        return this.events.openViews !== undefined;
      },
      moving: (value) => this.events.moving?.(value),
      point: (at) => this.events.point?.(at),
      click: (click) => this.events.click?.(click),
      box: (box) => this.events.box?.(box),
      context: (at) => this.events.context?.(at) ?? false,
    });
    this.#observer = new ResizeObserver(() => this.#schedule());
    this.#observer.observe(canvas);
    this.#restore();
  }

  get camera() {
    return this.#camera;
  }

  get sight() {
    return sightOf(this.#camera, [this.canvas.clientWidth, this.canvas.clientHeight]);
  }

  setInsets(insets: Insets | (() => Insets)) {
    this.#insets = insets;
  }

  setDragMode(mode: DragMode) {
    this.#input.mode = mode;
  }

  set boxSelection(enabled: boolean) {
    this.#input.boxSelection = enabled;
  }

  set partContext(enabled: boolean) {
    this.#input.partContext = enabled;
  }

  /** One atomic draw snapshot. Even adding or removing every body never implicitly fits or resets. */
  setBodies(bodies: readonly ViewBody[]) {
    const result = this.#scene.replace(bodies);
    if (result === "ready") {
      this.#needsUpload = true;
      this.#schedule();
    }
    return result;
  }

  setMarks(marks: Marks) {
    this.#marks = marks;
    this.#needsUpload = true;
    this.#schedule();
  }

  setAppearance(appearance: ViewAppearance) {
    if (appearance === this.#appearance) return;
    if (appearance.caps !== this.#appearance.caps) this.#needsUpload = true;
    this.#appearance = appearance;
    this.#schedule();
  }

  setView(view: StandardView) {
    this.#move(standardView(this.#camera, view));
  }

  zoom(factor: number) {
    if (Number.isFinite(factor) && factor > 0) this.#move(zoom(this.#camera, factor));
  }

  /** An owner can fit an explicit world-space area as well as the visible geometry. */
  fit(bounds = this.events.fitBounds?.()) {
    const { clientWidth, clientHeight } = this.canvas;
    if (!clientWidth || !clientHeight) {
      this.#pendingFit = () => this.fit(bounds);
      return;
    }
    this.#pendingFit = undefined;
    const box = bounds ?? this.#scene.bounds;
    const insets = typeof this.#insets === "function" ? this.#insets() : this.#insets;
    if (box) this.#move(fit(this.#camera, box, [clientWidth, clientHeight], insets));
  }

  reset(bounds?: Bounds) {
    this.#move(HOME);
    this.fit(bounds);
  }

  #move(camera: Camera) {
    this.#camera = camera;
    this.events.camera?.(camera);
    this.#schedule();
  }

  #lost = (event: Event) => {
    event.preventDefault(); // Let the browser restore the context later.
    this.#renderer = null;
    this.events.status?.("unavailable");
  };

  #restore = () => {
    this.#renderer = startRenderer(this.canvas);
    this.#needsUpload = true;
    this.events.status?.(this.#renderer ? "ready" : "unavailable");
    this.#schedule();
  };

  #schedule() {
    if (this.#frame === undefined && !this.#listeners.signal.aborted) {
      this.#frame = requestAnimationFrame(this.#draw);
    }
  }

  #draw = () => {
    this.#frame = undefined;
    const { canvas } = this;
    const { clientWidth: width, clientHeight: height } = canvas;
    if (!width || !height) return;
    this.#pendingFit?.();
    if (!this.#renderer) return;
    sizeBuffer(canvas, width, height);
    if (this.#needsUpload && !this.#renderer.update(this.#scene, this.#marks, this.#appearance.caps)) {
      this.#renderer.dispose();
      this.#renderer = null;
      this.events.status?.("unavailable");
      return;
    }
    this.#needsUpload = false;
    this.#renderer.draw(this.#scene, this.#marks, this.#appearance, this.#camera, width, height);
  };

  dispose() {
    this.#listeners.abort();
    this.#observer.disconnect();
    this.#input.dispose();
    if (this.#frame !== undefined) cancelAnimationFrame(this.#frame);
    this.#renderer?.releaseCanvas();
    this.#renderer = null;
    this.#scene.replace([]);
    this.#marks = NO_MARKS;
    this.#appearance = NO_APPEARANCE;
    this.#pendingFit = undefined;
  }
}
