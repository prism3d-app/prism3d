import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { bodyId, type Vector, type ViewBody } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing } from "lit";
import { live } from "lit/directives/live.js";
import type { DrawLines, Purpose, Toolpath } from "../../toolpath/format";
import { layerEnd, prefixThrough } from "../../toolpath/move-order";
import "./toolpath.css";

const palette: Record<Purpose, readonly [string, Vector]> = {
  outer: ["Outer wall", [1, 0.48, 0.13]],
  inner: ["Inner wall", [1, 0.75, 0.22]],
  sparse: ["Sparse infill", [0.16, 0.66, 0.83]],
  solid: ["Internal solid infill", [0.16, 0.55, 1]],
  top: ["Top surface", [0.73, 0.48, 0.95]],
  bottom: ["Bottom surface", [1, 0.38, 0.43]],
  support: ["Support", [0.26, 0.81, 0.57]],
  other: ["Unclassified", [0.83, 0.86, 0.91]],
};

function drawBody({ purpose, points }: DrawLines): ViewBody {
  return { id: bodyId(`path:${purpose}`), geometry: { points, lines: true }, color: palette[purpose][1] };
}

function rangeValue(event: Event, max: number) {
  const input = event.currentTarget;
  if (!(input instanceof HTMLInputElement)) return;
  const value = input.valueAsNumber;
  return Number.isInteger(value) && value >= 1 && value <= max ? value : undefined;
}

/** Layer state changes which segments draw, not the geometry buffers, file session or camera. */
export class ToolpathPreview {
  readonly #bodies;
  #layer;
  #move: number | null = null;
  #view: ViewportView | undefined;
  #failed = false;
  #results = true;

  constructor(
    private readonly path: Toolpath,
    private readonly serverResult = false,
  ) {
    this.#bodies = path.lines.map(drawBody);
    this.#layer = path.heights.length;
  }

  get placed() {
    return this.#view !== undefined || this.#failed;
  }

  attach(placed?: HTMLElement) {
    if (!placed) {
      this.#failed = true;
      return;
    }
    // The loader constructed the exact registered viewport tag.
    const view = placed as ViewportView;
    view.label = "3D toolpath";
    this.#view = view;
    this.#applyLayer();
  }

  #applyLayer() {
    if (!this.#view) return;
    const layer = this.#layer - 1;
    const ordinal = this.#move === null ? null : layerEnd(this.path.lines, layer - 1) + this.#move;
    this.#view.bodies = this.#bodies.map((body, index) => ({
      ...body,
      linePrefix: this.#prefix(this.path.lines[index], layer, ordinal),
    }));
  }

  #prefix(line: DrawLines | undefined, layer: number, ordinal: number | null) {
    if (!line) return 0;
    return ordinal === null ? (line.ends[layer] ?? 0) : prefixThrough(line, layer, ordinal);
  }

  #navigate(event: Event, update: () => void) {
    const layer = rangeValue(event, this.path.heights.length);
    if (layer === undefined || layer === this.#layer) return;
    this.#layer = layer;
    this.#move = null;
    this.#applyLayer();
    update();
  }

  #step(event: Event, count: number, update: () => void) {
    const move = rangeValue(event, count);
    if (move === undefined) return;
    this.#move = move;
    this.#applyLayer();
    update();
  }

  #moves(update: () => void) {
    const lines = this.path.lines;
    const count = layerEnd(lines, this.#layer - 1) - layerEnd(lines, this.#layer - 2);
    const move = this.#move ?? count;
    return html`<label class="slicer-page-path-moves">
      <span>Move ${move} / ${count}</span>
      <input type="range" min="1" max=${count} .value=${live(String(move))} ?disabled=${count === 1}
        aria-label="Deposited move" aria-valuetext=${`${move} of ${count} deposited moves in layer ${this.#layer}`}
        @input=${(event: Event) => this.#step(event, count, update)}>
    </label>`;
  }

  #legend() {
    return html`<aside class="slicer-page-path-results" aria-label="Results">
      <h2 class="slicer-page-path-heading">Preview only</h2>
      ${this.serverResult ? html`<p>Model toolpath, not a printer simulation.</p>` : nothing}
      <p>Line type</p>
      <ul class="slicer-page-path-key">${this.path.lines.map(({ purpose }) => {
        const [label, color] = palette[purpose];
        const css = color.map((channel) => Math.round(channel * 255)).join(" ");
        return html`<li class="slicer-page-path-type">${label}<span class="slicer-page-path-swatch" style=${`--path-color: rgb(${css})`} aria-hidden="true"></span></li>`;
      })}</ul>
    </aside>`;
  }

  render(update: () => void) {
    const total = this.path.heights.length;
    const height = `${this.path.heights[this.#layer - 1]?.toFixed(2)} mm`;
    const layer = `Layer ${this.#layer} of ${total}`;
    return html`<section class="slicer-page-path-preview" aria-label="Toolpath preview">
      <div class="slicer-page-tools slicer-page-path-tools">
        <span>Color by <strong>Line type</strong></span>
        <button type="button" class="chip" aria-expanded=${this.#results} @click=${() => {
          this.#results = !this.#results;
          update();
        }}>${this.#results ? "Hide results" : "Results"}</button>
      </div>
      <div class="slicer-page-path-stage">
        <div class="slicer-page-path-view">
          ${this.#view ?? html`<p class="slicer-page-path-view-note" role="status">${this.#failed ? "3D preview is unavailable." : "Loading 3D view…"}</p>`}
          ${this.#moves(update)}
        </div>
        ${
          total > 1
            ? html`<label class="slicer-page-path-layers">
          <span>Layer</span>
          <span class="slicer-page-path-end" aria-hidden="true">${total}</span>
          <input class="slicer-page-path-slider" type="range" min="1" max=${total} .value=${String(this.#layer)} aria-label="Layer"
            aria-valuetext=${`${layer}, Z ${height}`} @input=${(event: Event) => this.#navigate(event, update)}>
          <span class="slicer-page-path-end" aria-hidden="true">1</span>
        </label>`
            : nothing
        }
        ${this.#results ? this.#legend() : nothing}
      </div>
      <footer class="slicer-page-status slicer-page-path-status"><span>${layer} · Z ${height}</span><span>Preview only</span></footer>
    </section>`;
  }
}

/** A slow publication load must not hold a draw packet for each superseded file. */
export class ToolpathMount {
  #current: ToolpathPreview | undefined;
  #pending = false;

  sync(preview: ToolpathPreview | undefined, runtime: BrowserRuntime, update: () => void) {
    this.#current = preview;
    if (!preview || preview.placed || this.#pending) return;
    this.#pending = true;
    void this.#place(runtime, update);
  }

  async #place(runtime: BrowserRuntime, update: () => void) {
    let view: HTMLElement | undefined;
    try {
      view = await runtime.place("host", "viewport-view");
    } catch {
      // The currently shown preview reports publication failure without losing its file actions.
    }
    this.#pending = false;
    if (!this.#current) return;
    this.#current.attach(view);
    update();
  }

  disconnect() {
    this.#current = undefined;
  }
}
