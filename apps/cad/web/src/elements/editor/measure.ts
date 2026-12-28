import { html, type ReactiveController, render } from "lit";
import { type MeasureValue, measurePanel } from "../../../../../../shared/web/src/viewport/measure-panel";
import type { Measurement, ViewPart } from "../../build/measurement";
import type { OpenDesign } from "../../open/open-design";
import { showDistance } from "../../section/plane";
import type { Picked } from "../../select/parts";
import type { CadEditor } from "./editor";
import { selectionNames } from "./selected";

interface Query {
  readonly design: OpenDesign;
  readonly seen: number;
  readonly picks: readonly Picked[];
}

type Reading = Query & ({ readonly pending: true } | { readonly pending: false; readonly value?: Measurement });

const NO_PICKS: readonly Picked[] = [];
const isPart = (part: Picked): part is ViewPart => part.kind !== "body";
const needsReading = (picks: readonly Picked[]) =>
  picks.length === 2 || (picks.length === 1 && picks[0]?.kind === "edge");

/** Owns the read request and the unsaved measurement UI, not design history. */
export class CadMeasure implements ReactiveController {
  #panel: HTMLElement | undefined;
  #reading: Reading | undefined;
  #copied: string | undefined;

  constructor(
    private readonly host: CadEditor,
    private readonly allows: () => boolean,
  ) {
    host.addController(this);
  }

  get active() {
    return this.host.design?.drawing.selection.measuring === true;
  }

  get panel() {
    if (!this.active) return undefined;
    this.#panel ??= this.host.ownerDocument.createElement("div");
    return this.#panel;
  }

  #picks(design: OpenDesign | undefined) {
    return design?.drawing.selection.picked ?? NO_PICKS;
  }

  #canStart() {
    const design = this.host.design;
    return !!design && !design.shown.unavailable && this.allows();
  }

  #toggle = () => {
    if (!this.#canStart()) return;
    this.host.design?.drawing.selection.request(this.active ? undefined : "measure");
    this.host.requestUpdate();
  };

  tool() {
    return html`<button type="button" class="chip cad-editor-measure-tool" aria-pressed=${this.active}
      ?disabled=${!this.#canStart()} @click=${this.#toggle}>Measure</button>`;
  }

  hostUpdate() {
    if (this.active && !this.#canStart()) this.host.design?.drawing.selection.request(undefined);
    const query = this.#query();
    if (!query) {
      this.#clearReading();
      return;
    }
    const reading = this.#reading;
    if (reading?.design === query.design && reading.seen === query.seen && reading.picks === query.picks) return;
    const pending = { ...query, pending: true } as const;
    this.#reading = pending;
    this.#copied = undefined;
    const picks = query.picks.filter(isPart).map(({ body, kind, index }) => ({ body, kind, index }));
    void query.design.measure(query.seen, picks).then(
      (value) => this.#answer(pending, value),
      () => this.#answer(pending),
    );
  }

  #query(): Query | undefined {
    const { design } = this.host;
    if (!this.active || !design) return undefined;
    const { view, stopped } = design.shown;
    const picks = this.#picks(design);
    if (!view || stopped || !needsReading(picks)) return undefined;
    return { design, seen: view.number, picks };
  }

  #answer(pending: Reading, value?: Measurement) {
    if (this.#reading !== pending) return;
    this.#reading = value ? { ...pending, pending: false, value } : { ...pending, pending: false };
    this.host.requestUpdate();
  }

  hostDisconnected() {
    this.#clearReading();
  }

  #clearReading() {
    this.#reading = undefined;
    this.#copied = undefined;
  }

  #copy = async ({ text }: MeasureValue) => {
    const reading = this.#reading;
    let message: string;
    try {
      await navigator.clipboard.writeText(text);
      message = "Copied.";
    } catch {
      message = "Couldn’t copy. Select the value to copy it manually.";
    }
    if (this.#reading !== reading) return;
    this.#copied = message;
    this.host.requestUpdate();
  };

  hostUpdated() {
    const { design } = this.host;
    const panel = this.panel;
    if (!design || !panel) return;
    const picks = this.#picks(design);
    const names = picks.map(selectionNames(design.shown, design.drawing).fullName);
    const reading = this.#reading;
    const value = reading?.pending === false ? reading.value : undefined;
    const values = value
      ? [
          {
            label: value.kind === "length" ? "Length" : "Shortest distance",
            text: showDistance(value.mm, design.shown.state.design.units),
          },
        ]
      : [];
    render(
      measurePanel({ names, values, note: noteOf(picks, reading), copy: this.#copy, copied: this.#copied }),
      panel,
    );
  }
}

function noteOf(picks: readonly Picked[], reading: Reading | undefined) {
  if (!picks.length) return "Select an edge to read its length, or pick two parts to measure between them.";
  if (!needsReading(picks)) return "Select a second part to measure the distance.";
  if (reading?.pending) return "Measuring…";
  return reading?.value ? undefined : "An exact measurement isn’t available for this view.";
}
