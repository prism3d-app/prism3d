import { html, nothing } from "lit";
import { live } from "lit/directives/live.js";

type Bound = "first" | "last";

/** Inclusive one-based layer selection. Each thumb can move up to, but not past, the other. */
export class LayerRange {
  first = 1;
  last: number;

  constructor(private readonly heights: Float64Array) {
    this.last = heights.length;
  }

  get label() {
    return this.first === this.last
      ? `Layer ${this.last} of ${this.heights.length}`
      : `Layers ${this.first}–${this.last}`;
  }

  get height() {
    return `${this.heights[this.last - 1]?.toFixed(2)} mm`;
  }

  button(update: () => void) {
    if (this.heights.length < 2) return nothing;
    const single = this.first === this.last;
    const label = single ? "Single layer" : `${this.first}–${this.last}`;
    const action = single ? "show layers from the start" : "show last layer only";
    return html`<button type="button" class="chip" ?disabled=${this.last === 1}
      aria-label=${`${label}: ${action}`}
      @click=${() => {
        this.first = single ? 1 : this.last;
        update();
      }}>${label}</button>`;
  }

  #move(bound: Bound, event: Event, changed: (bound: Bound) => void) {
    const input = event.currentTarget;
    if (!(input instanceof HTMLInputElement)) return;
    const picked = input.valueAsNumber;
    if (!Number.isInteger(picked)) return;
    const value = bound === "first" ? Math.min(picked, this.last) : Math.max(picked, this.first);
    // The inputs share the full scale, even though a handle may not cross its peer.
    if (value !== picked) input.value = String(value);
    if (value === this[bound]) return;
    this[bound] = value;
    changed(bound);
  }

  #thumb(bound: Bound, changed: (bound: Bound) => void) {
    const first = bound === "first";
    const value = this[bound];
    const height = this.heights[value - 1]?.toFixed(2);
    return html`<input class=${`slicer-page-path-thumb slicer-page-path-thumb-${bound}`}
      type="range" min="1" max=${this.heights.length} .value=${live(String(value))}
      aria-label=${first ? "First layer" : "Last layer"}
      aria-valuemin=${first ? 1 : this.first} aria-valuemax=${first ? this.last : this.heights.length}
      aria-valuetext=${`Layer ${value} of ${this.heights.length}, Z ${height} mm`}
      @input=${(event: Event) => this.#move(bound, event, changed)}>`;
  }

  render(changed: (bound: Bound) => void) {
    const total = this.heights.length;
    if (total < 2) return nothing;
    const fromTop = (layer: number) => `${(100 * (total - layer)) / (total - 1)}%`;
    return html`<div class="slicer-page-path-layers" role="group" aria-label="Layer range">
      <span aria-hidden="true">Layer</span>
      <span class="slicer-page-path-end" aria-hidden="true">${total}</span>
      <div class="slicer-page-path-track" style=${`--first-layer: ${fromTop(this.first)}; --last-layer: ${fromTop(this.last)}`}>
        <div class="slicer-page-path-rail" aria-hidden="true">
          <span class="slicer-page-path-marker-first">${this.first}</span>
          <span class="slicer-page-path-marker-last">${this.last}</span>
          <span class="slicer-page-path-layer-height">Z ${this.height}</span>
        </div>
        ${this.#thumb("first", changed)}
        ${this.#thumb("last", changed)}
      </div>
      <span class="slicer-page-path-end" aria-hidden="true">1</span>
    </div>`;
  }
}
