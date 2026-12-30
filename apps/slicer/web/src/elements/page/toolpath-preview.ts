import { bodyId, fitsScene, type Vector, type ViewBody } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, nothing, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import type { DrawLines, Purpose, Toolpath, Travel } from "../../toolpath/format";
import { countThrough, layerEnd, prefixThrough } from "../../toolpath/move-order";
import { LayerRange } from "./layer-range";
import "./toolpath.css";

type LineType = Purpose | "travel";
const palette: Record<LineType, readonly [string, Vector]> = {
  outer: ["Outer wall", [1, 0.48, 0.13]],
  inner: ["Inner wall", [1, 0.75, 0.22]],
  sparse: ["Sparse infill", [0.16, 0.66, 0.83]],
  solid: ["Internal solid infill", [0.16, 0.55, 1]],
  top: ["Top surface", [0.73, 0.48, 0.95]],
  bottom: ["Bottom surface", [1, 0.38, 0.43]],
  support: ["Support", [0.26, 0.81, 0.57]],
  other: ["Unclassified", [0.83, 0.86, 0.91]],
  travel: ["Travel", [0.55, 0.63, 0.72]],
};

function drawBody(purpose: LineType, points: Float32Array): ViewBody {
  return { id: bodyId(`path:${purpose}`), geometry: { points, lines: true }, color: palette[purpose][1] };
}

function travelBatch(travel: Travel, bodies: readonly ViewBody[]) {
  if (!travel || travel === "omitted") return;
  const body = drawBody("travel", travel.points);
  // Never reduce the deposited preview's existing scene budget to make room for an overlay.
  return fitsScene([...bodies, body]) ? { body, before: travel.before } : undefined;
}

function rangeValue(event: Event, max: number) {
  const input = event.currentTarget;
  if (!(input instanceof HTMLInputElement)) return;
  const value = input.valueAsNumber;
  return Number.isInteger(value) && value >= 1 && value <= max ? value : undefined;
}

function panelButton(name: string, opened: boolean, toggle: () => void) {
  return html`<button type="button" class="chip" aria-expanded=${opened}
    @click=${toggle}>${opened ? `Hide ${name.toLowerCase()}` : name}</button>`;
}

/** Layer, move and visibility controls change draw counts, not the geometry, file or camera. */
export class ToolpathPreview {
  readonly #batches;
  readonly #travel;
  readonly #types: readonly LineType[];
  readonly #hidden = new Set<LineType>();
  readonly #layers;
  #move: number | null = null;
  #view: ViewportView | undefined;
  #failed = false;
  #results: boolean;
  #plates: boolean;

  constructor(
    private readonly path: Toolpath,
    private readonly options: {
      readonly details?: TemplateResult;
      readonly showResults?: boolean;
      readonly showPlates?: boolean;
    } = {},
  ) {
    this.#batches = path.lines.map((line) => ({ line, body: drawBody(line.purpose, line.points) }));
    this.#travel = travelBatch(
      path.travel,
      this.#batches.map(({ body }) => body),
    );
    const purposes: LineType[] = path.lines.map(({ purpose }) => purpose);
    if (this.#travel) purposes.push("travel");
    this.#types = purposes;
    this.#layers = new LayerRange(path.heights);
    this.#results = options.showResults ?? true;
    this.#plates = options.showPlates ?? false;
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
    this.#drawSelection();
  }

  #drawSelection() {
    if (!this.#view) return;
    const layer = this.#layers.last - 1;
    const prior = this.#layers.first - 2;
    const ordinal = this.#move === null ? null : layerEnd(this.path.lines, layer - 1) + this.#move;
    // Keep every buffer attached so hiding a line type cannot change Fit or need another upload.
    const bodies: ViewBody[] = this.#batches.map(({ body, line }) => ({
      ...body,
      lineRange: this.#lineRange(line, prior, layer, ordinal),
    }));
    const travel = this.#travelRange(prior, layer, ordinal);
    if (travel) bodies.push(travel);
    this.#view.bodies = bodies;
  }

  #travelRange(prior: number, layer: number, ordinal: number | null): ViewBody | undefined {
    if (!this.#travel) return;
    const limit = ordinal ?? layerEnd(this.path.lines, layer);
    const { body, before } = this.#travel;
    const start = countThrough(before, layerEnd(this.path.lines, prior));
    return { ...body, lineRange: [start, this.#hidden.has("travel") ? start : countThrough(before, limit)] };
  }

  #lineRange(
    line: DrawLines,
    prior: number,
    layer: number,
    ordinal: number | null,
  ): NonNullable<ViewBody["lineRange"]> {
    const start = line.ends[prior] ?? 0;
    if (this.#hidden.has(line.purpose)) return [start, start];
    return [start, ordinal === null ? (line.ends[layer] ?? 0) : prefixThrough(line, layer, ordinal)];
  }

  #step(event: Event, count: number, update: () => void) {
    const move = rangeValue(event, count);
    if (move === undefined) return;
    this.#move = move;
    this.#drawSelection();
    update();
  }

  #moves(update: () => void) {
    const lines = this.path.lines;
    const layer = this.#layers.last;
    const count = layerEnd(lines, layer - 1) - layerEnd(lines, layer - 2);
    const move = this.#move ?? count;
    return html`<label class="slicer-page-path-moves">
      <span>Move ${move} / ${count}</span>
      <input class="slicer-page-path-move-slider" type="range" min="1" max=${count}
        .value=${live(String(move))} ?disabled=${count === 1}
        aria-label="Deposited move" aria-valuetext=${`${move} of ${count} deposited moves in layer ${layer}`}
        @input=${(event: Event) => this.#step(event, count, update)}>
    </label>`;
  }

  #toggle(purpose: LineType, update: () => void) {
    if (!this.#hidden.delete(purpose)) this.#hidden.add(purpose);
    this.#drawSelection();
    update();
  }

  #legend(update: () => void) {
    return html`<aside class="slicer-page-path-results" aria-label="Results">
      <h2 class="slicer-page-path-heading">Preview only</h2>
      ${this.options.details ? html`<p>Model toolpath, not a printer simulation.</p>${this.options.details}` : nothing}
      ${this.path.travel && !this.#travel ? html`<p>Travel omitted: exceeds preview limits.</p>` : nothing}
      <div role="group" aria-label="Line type">
        <div class="slicer-page-path-key-header">
          <span aria-hidden="true">Line type</span>
          <button type="button" class="chip" @click=${() => {
            this.#hidden.clear();
            this.#drawSelection();
            update();
          }}>Show all</button>
        </div>
        <ul class="slicer-page-path-key">${this.#types.map((purpose) => {
          const [label, color] = palette[purpose];
          const css = color.map((channel) => Math.round(channel * 255)).join(" ");
          return html`<li class="slicer-page-path-type">
            <label class="checkbox"><input type="checkbox" .checked=${live(!this.#hidden.has(purpose))}
              @change=${() => this.#toggle(purpose, update)} />${label}</label>
            <span class="slicer-page-path-swatch" style=${`--path-color: rgb(${css})`} aria-hidden="true"></span>
          </li>`;
        })}</ul>
      </div>
    </aside>`;
  }

  #tools(update: () => void, hasPlates: boolean, showPlates: boolean, compact: boolean) {
    return html`
      <div class="slicer-page-tools slicer-page-path-tools">
        ${
          hasPlates
            ? panelButton("Plates", showPlates, () => {
                this.#plates = !showPlates;
                if (compact && this.#plates) this.#results = false;
                update();
              })
            : nothing
        }
        <span>Color by <strong>Line type</strong></span>
        ${this.#layers.button(() => {
          this.#drawSelection();
          update();
        })}
        ${panelButton("Results", this.#results, () => {
          this.#results = !this.#results;
          if (compact && this.#results) this.#plates = false;
          update();
        })}
      </div>`;
  }

  render(update: () => void, plates: TemplateResult | typeof nothing = nothing, compact = false) {
    const hasPlates = plates !== nothing;
    const showPlates = this.#plates && hasPlates && (!compact || !this.#results);
    return html`<section class="slicer-page-path-preview" aria-label="Toolpath preview">
      ${this.#tools(update, hasPlates, showPlates, compact)}
      <div class="slicer-page-path-stage">
        ${showPlates ? html`<aside class="slicer-page-path-plates" aria-label="Plates">${plates}</aside>` : nothing}
        <div class="slicer-page-path-view">
          ${this.#view ?? html`<p class="slicer-page-path-view-note" role="status">${this.#failed ? "3D preview is unavailable." : "Loading 3D view…"}</p>`}
          ${this.#moves(update)}
        </div>
        ${this.#layers.render((bound) => {
          if (bound === "last") this.#move = null;
          this.#drawSelection();
          update();
        })}
        ${this.#results ? this.#legend(update) : nothing}
      </div>
      <footer class="slicer-page-status slicer-page-path-status"><span>${this.#layers.label} · Z ${this.#layers.height}</span><span>Preview only</span></footer>
    </section>`;
  }
}
