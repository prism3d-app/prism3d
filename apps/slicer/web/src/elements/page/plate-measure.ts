import type { ViewBody, ViewportClick } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { html, render } from "lit";
import { type MeasureValue, measurePanel } from "../../../../../../shared/web/src/viewport/measure-panel";
import { surfacePicker } from "../../measure/surface";
import {
  appendPick,
  isPickKind,
  measureMarks,
  measureValues,
  type Pick,
  type PickKind,
  type Picks,
  pickNames,
  pickNote,
} from "./measure-presentation";
import { placementIcon } from "./placement-icons";

const NO_PICKS: Picks = [];

interface Measuring {
  readonly picks: Picks;
  readonly values: readonly MeasureValue[];
  readonly miss: boolean;
  readonly copied?: string;
}

/** Owns the temporary picks and the shared measurement card, not the open model or plate selection. */
export class PlateMeasure {
  readonly #tools: HTMLElement;
  readonly #panel: HTMLElement;
  readonly #listeners = new AbortController();
  #picker: ReturnType<typeof surfacePicker> | undefined;
  #measuring: Measuring | undefined;
  #kind: PickKind = "point";
  #blocked = false;

  get active() {
    return this.#measuring !== undefined;
  }

  constructor(
    private readonly view: ViewportView,
    private readonly updated?: () => void,
  ) {
    this.#tools = view.ownerDocument.createElement("div");
    this.#tools.className = "slicer-page-measure-tools";
    this.#panel = view.ownerDocument.createElement("div");
    this.#panel.className = "slicer-page-measure-panel";
    view.tools = this.#tools;
    view.addEventListener("viewport-click", this.#pick, { signal: this.#listeners.signal });
    this.#draw();
  }

  show(bodies: readonly ViewBody[] | undefined) {
    this.#picker = bodies && surfacePicker(bodies);
    this.#close(false);
  }

  dispose() {
    this.#listeners.abort();
    this.show(undefined);
  }

  block(blocked: boolean) {
    if (blocked === this.#blocked) return;
    this.#blocked = blocked;
    if (blocked) this.#close(false);
    else this.#draw();
  }

  escape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.defaultPrevented || !this.#measuring) return;
    // A native camera-help dialog owns Escape while it is open.
    if (event.target instanceof Element && event.target.closest("dialog")) return;
    event.preventDefault();
    this.#close(true);
  }

  #toggle = () => {
    if (this.#measuring) this.#close(true);
    else if (this.#picker) this.#setPicks(NO_PICKS);
  };

  #close(focus: boolean) {
    this.#kind = "point";
    this.#setPicks(undefined);
    if (focus) this.#tools.querySelector("button")?.focus();
  }

  #changeKind = ({ currentTarget }: Event) => {
    if (!(currentTarget instanceof HTMLSelectElement)) return;
    const kind = currentTarget.value;
    if (!isPickKind(kind) || kind === this.#kind) return;
    const wasRim = this.#kind === "rim";
    this.#kind = kind;
    if (kind === "rim" || wasRim) return this.#setPicks(NO_PICKS);
    if (this.#measuring?.miss) this.#measuring = { ...this.#measuring, miss: false };
    this.#draw();
  };

  #clear = () => {
    this.#setPicks(NO_PICKS);
    this.view.querySelector("canvas")?.focus();
  };

  #setPicks(picks: Picks | undefined, miss = false) {
    this.#measuring = picks && { picks, values: measureValues(picks), miss };
    this.view.marks = measureMarks(picks);
    this.#draw();
  }

  #pick = ({ detail }: CustomEvent<ViewportClick>) => {
    const measuring = this.#measuring;
    if (!measuring || this.#picker?.status !== "ready" || detail.count > 1) return;
    const sight = this.view.sight;
    if (!sight || this.#viewUnavailable()) {
      this.#setPicks(NO_PICKS);
      return;
    }
    const pick = this.#findPick(this.#picker, sight, detail);
    if (pick) this.#setPicks(appendPick(measuring.picks, pick));
    else if (this.#kind === "rim") this.#setPicks(NO_PICKS, true);
    else {
      this.#measuring = { ...measuring, miss: true };
      this.#draw();
    }
  };

  #findPick(
    picker: Extract<ReturnType<typeof surfacePicker>, { status: "ready" }>,
    sight: NonNullable<ViewportView["sight"]>,
    detail: ViewportClick,
  ): Pick | null {
    if (this.#kind === "rim") return picker.pickRim(sight, detail);
    if (this.#kind !== "point") return picker.pickFeature(sight, detail, this.#kind);
    const point = picker.pick(sight, detail);
    return point && { kind: "point", ...point };
  }

  #viewUnavailable() {
    // The shared view reports a failed scene or renderer through its preview notice.
    return !!this.view.querySelector(".viewport-view-notice");
  }

  #copy = async ({ text }: MeasureValue) => {
    const picks = this.#measuring?.picks;
    if (!picks?.length) return;
    let message: string;
    try {
      await navigator.clipboard.writeText(text);
      message = "Copied.";
    } catch {
      message = "Couldn’t copy. Select the value to copy it manually.";
    }
    if (this.#measuring?.picks !== picks) return;
    this.#measuring = { ...this.#measuring, copied: message };
    this.#draw();
  };

  #note({ picks, miss }: Measuring, values: readonly MeasureValue[]) {
    if (this.#viewUnavailable()) return "Measure is unavailable without a 3D preview.";
    if (this.#picker?.status === "empty") return "This plate has no model surfaces to measure.";
    if (this.#picker?.status === "too-dense") return "This plate has too many mesh triangles to measure here.";
    return pickNote(picks, this.#kind, miss, values);
  }

  #draw() {
    const measuring = this.#measuring;
    render(
      html`<button type="button" class="chip slicer-page-measure-toggle" aria-pressed=${!!measuring}
        ?disabled=${!this.#picker || this.#blocked} @click=${this.#toggle}>${placementIcon("measure")}<span>Measure</span></button>
        ${
          measuring && this.#picker?.status === "ready"
            ? html`<select class="slicer-page-measure-kind" aria-label="Measure pick type"
                .value=${this.#kind} @change=${this.#changeKind}>
                <option value="point">Point</option>
                <option value="edge">Edge</option>
                <option value="face">Face</option>
                <option value="rim">Rim</option>
              </select>`
            : ""
        }`,
      this.#tools,
    );
    this.view.classList.toggle("slicer-page-measuring", !!measuring && this.#picker?.status === "ready");
    this.view.toolPanel = measuring ? this.#panel : undefined;
    this.updated?.();
    if (!measuring) return;
    const { picks, values, copied } = measuring;
    render(
      html`${measurePanel({
        names: picks.map(({ kind }, i) => `${pickNames[kind]} ${i + 1}`),
        values,
        note: this.#note(measuring, values),
        copy: this.#copy,
        copied,
      })}
      <div class="slicer-page-measure-actions">
        <button type="button" class="chip" aria-label="Clear measured points"
          ?disabled=${!picks.length} @click=${this.#clear}>Clear</button>
        <button type="button" class="chip" aria-label="Close Measure" @click=${() => this.#close(true)}>Close</button>
      </div>`,
      this.#panel,
    );
  }
}
