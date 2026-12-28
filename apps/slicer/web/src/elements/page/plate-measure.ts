import { NO_MARKS, type ViewBody, type ViewportClick } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, render } from "lit";
import { type MeasureValue, measurePanel } from "../../../../../../shared/web/src/viewport/measure-panel";
import { type SurfacePoint, surfacePicker, surfaceReading } from "../../measure/surface";

type Points = readonly [] | readonly [SurfacePoint] | readonly [SurfacePoint, SurfacePoint];
const NO_POINTS: Points = [];

interface Measuring {
  readonly points: Points;
  readonly miss: boolean;
  readonly copied?: string;
}

function valuesFor(points: Points): readonly MeasureValue[] {
  if (points.length !== 2) return [];
  const { distanceMm, planeAngleDegrees } = surfaceReading(...points);
  const distance = { label: "Point distance", text: `${distanceMm.toFixed(2)} mm` };
  return planeAngleDegrees === null
    ? [distance]
    : [distance, { label: "Plane angle", text: `${planeAngleDegrees.toFixed(2)}°` }];
}

function pickNote(points: Points, miss: boolean, hasAngle: boolean) {
  const prefix = miss ? "No model surface at that location. " : "";
  if (points.length === 0) return `${prefix}Click the first location on a visible model surface.`;
  if (points.length === 1) return `${prefix}Click a second location on a visible model surface.`;
  const angle = hasAngle ? "" : " Plane angle is unavailable for these points.";
  return `${prefix}Approximate — measured from mesh triangles.${angle} Click to start a new pair.`;
}

/** Owns the temporary picks and the shared measurement card, not the open model or plate selection. */
export class PlateMeasure {
  readonly #tools: HTMLElement;
  readonly #panel: HTMLElement;
  readonly #listeners = new AbortController();
  #picker: ReturnType<typeof surfacePicker> | undefined;
  #measuring: Measuring | undefined;

  constructor(private readonly view: ViewportView) {
    this.#tools = view.ownerDocument.createElement("div");
    this.#panel = view.ownerDocument.createElement("div");
    this.#panel.className = "slicer-page-measure-panel";
    view.tools = this.#tools;
    view.addEventListener("viewport-click", this.#pick, { signal: this.#listeners.signal });
    this.#draw();
  }

  show(bodies: readonly ViewBody[] | undefined) {
    this.#picker = bodies && surfacePicker(bodies);
    this.#setPoints(undefined);
  }

  dispose() {
    this.#listeners.abort();
    this.show(undefined);
  }

  escape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.defaultPrevented || !this.#measuring) return;
    // A native camera-help dialog owns Escape while it is open.
    if (event.target instanceof Element && event.target.closest("dialog")) return;
    event.preventDefault();
    this.#close();
  }

  #toggle = () => {
    if (this.#measuring) this.#close();
    else if (this.#picker) this.#setPoints(NO_POINTS);
  };

  #close = () => {
    this.#setPoints(undefined);
    this.#tools.querySelector("button")?.focus();
  };

  #clear = () => {
    this.#setPoints(NO_POINTS);
    this.view.querySelector("canvas")?.focus();
  };

  #setPoints(points: Points | undefined) {
    this.#measuring = points && { points, miss: false };
    this.view.marks = points?.length
      ? {
          tints: [],
          strokes: points.map(({ position }) => ({
            points: new Float32Array([...position, ...position]),
            color: [0.1, 0.63, 0.92],
            width: 9,
          })),
        }
      : NO_MARKS;
    this.#draw();
  }

  #pick = ({ detail }: CustomEvent<ViewportClick>) => {
    const measuring = this.#measuring;
    if (!measuring || this.#picker?.status !== "ready" || detail.count > 1) return;
    const sight = this.view.sight;
    if (!sight || this.#viewUnavailable()) {
      this.#setPoints(NO_POINTS);
      return;
    }
    const point = this.#picker.pick(sight, detail);
    if (!point) {
      this.#measuring = { ...measuring, miss: true };
      this.#draw();
      return;
    }
    this.#setPoints(measuring.points.length === 1 ? [measuring.points[0], point] : [point]);
  };

  #viewUnavailable() {
    // The shared view reports a failed scene or renderer through its preview notice.
    return !!this.view.querySelector(".viewport-view-notice");
  }

  #copy = async ({ text }: MeasureValue) => {
    const points = this.#measuring?.points;
    if (points?.length !== 2) return;
    let message: string;
    try {
      await navigator.clipboard.writeText(text);
      message = "Copied.";
    } catch {
      message = "Couldn’t copy. Select the value to copy it manually.";
    }
    if (this.#measuring?.points !== points) return;
    this.#measuring = { ...this.#measuring, copied: message };
    this.#draw();
  };

  #note({ points, miss }: Measuring, hasAngle: boolean) {
    if (this.#viewUnavailable()) return "Measure is unavailable without a 3D preview.";
    if (this.#picker?.status === "empty") return "This plate has no model surfaces to measure.";
    if (this.#picker?.status === "too-dense") return "This plate has too many mesh triangles to measure here.";
    return pickNote(points, miss, hasAngle);
  }

  #draw() {
    const measuring = this.#measuring;
    render(
      html`<button type="button" class="chip slicer-page-measure-toggle" aria-pressed=${!!measuring}
        ?disabled=${!this.#picker} @click=${this.#toggle}>Measure</button>`,
      this.#tools,
    );
    this.view.classList.toggle("slicer-page-measuring", !!measuring && this.#picker?.status === "ready");
    this.view.toolPanel = measuring ? this.#panel : undefined;
    if (!measuring) return;
    const { points, copied } = measuring;
    const values = valuesFor(points);
    render(
      html`${measurePanel({
        names: points.map((_, i) => `Point ${i + 1}`),
        values,
        note: this.#note(measuring, values.length === 2),
        copy: this.#copy,
        copied,
      })}
      <div class="slicer-page-measure-actions">
        <button type="button" class="chip" aria-label="Clear measured points"
          ?disabled=${!points.length} @click=${this.#clear}>Clear</button>
        <button type="button" class="chip" aria-label="Close Measure" @click=${this.#close}>Close</button>
      </div>`,
      this.#panel,
    );
  }
}
