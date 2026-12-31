import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { EditorPlateId } from "../../open/editor-document";
import type { OpenModel } from "../../open/open-model";
import type { PlatePreview, SourceSettings } from "../../open/preview";
import type { Item, Notice, Ready } from "../../open/worker-side";
import type { ServerSlice } from "../../server/slice";
import { notes, partCount } from "./notices";
import { warningsFor } from "./open-warnings";
import { type Panel, Panels } from "./panels";
import type { PlateCommands } from "./plate-commands";
import { serverPanel, sliceStatus } from "./server-slice";
import { sourceSettings } from "./source-settings";

type Plate = OpenModel["plates"][number];
const numberOf = (plate: Plate) => String(plate.number).padStart(2, "0");

// Keep the selection and dismissals with this browser copy, not with the page or the file name.
const views = new WeakMap<OpenModel, Plates>();

export function platesFor(model: OpenModel, ready: Ready) {
  let view = views.get(model);
  if (!view) {
    view = new Plates(model, ready);
    views.set(model, view);
  }
  return view;
}

function partRow(item: Item) {
  return html`
    <li class="slicer-page-part">
      <span aria-hidden="true">○</span>
      <bdi>${item.name || `Part ${item.index + 1}`}</bdi>
      ${item.printable ? nothing : html`<span class="slicer-page-caption">Not printable</span>`}
      ${
        item.warning
          ? html`
        <svg class="slicer-page-mark" role="img" aria-label="Warning" viewBox="0 0 16 16" width="16" height="16"
          fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="M8 1.5 15 14H1Z M8 6v3 M8 11.5v.1"></path>
        </svg>`
          : nothing
      }
    </li>`;
}

class Plates {
  #dismissedNotes = false;
  readonly #notes: Notice[] = [];
  #parts: Item[] = [];
  #selected: EditorPlateId | undefined;
  #readingParts = false;
  #readingNotes = false;
  #preview: PlatePreview | undefined;
  #settings: SourceSettings | undefined;
  #readingPreview = false;
  readonly panels = new Panels();
  update: (() => void) | undefined;
  server: ServerSlice | undefined;

  constructor(
    private readonly model: OpenModel,
    private readonly ready: Ready,
  ) {
    this.sync();
    if (ready.notes) void this.#moreNotes();
  }

  sync() {
    const plates = this.model.plates;
    if (plates.some(({ id }) => id === this.#selected)) this.update?.();
    else this.select(plates[0]?.id);
  }

  select = (plate: EditorPlateId | undefined) => {
    if (this.#selected === plate) return;
    this.#parts = [];
    this.#selected = plate;
    this.#readingParts = false;
    this.#settings = undefined;
    this.#preview = undefined;
    this.server?.selectPlate(plate);
    void this.#readPreview();
    if (this.selected?.items) void this.#moreParts();
    this.update?.();
  };

  get preview() {
    return this.#preview;
  }
  get selected() {
    return this.model.plates.find(({ id }) => id === this.#selected);
  }

  get downloadContext() {
    const saved = this.model.library?.saved;
    return {
      source: saved ? `${saved.projectTitle} / ${saved.fileName} / Revision ${saved.revision}` : this.model.name,
      plates: this.model.plates,
    };
  }

  async #readPreview(): Promise<void> {
    const plate = this.#selected;
    if (!plate || this.#readingPreview) return;
    this.#readingPreview = true;
    const answer = await this.model.preview(plate);
    this.#readingPreview = false;
    // A single bounded geometry copy may be in flight. Skip intermediate plate clicks.
    if (plate !== this.#selected) return this.#readPreview();
    if (!answer) return;
    this.#settings = answer.settings;
    this.#preview = answer.result;
    this.update?.();
  }

  toggle(panel: Panel | "both") {
    if (panel === "both") this.panels.toggleAll();
    else this.panels.toggle(panel);
    this.update?.();
  }

  #moreParts = async () => {
    const parts = this.#parts;
    if (!this.#selected || this.#readingParts) return;
    this.#readingParts = true;
    this.update?.();
    const rows = await this.model.items(this.#selected, parts.length);
    // A later selection, even of the same plate, has its own list.
    if (!rows || parts !== this.#parts) return;
    parts.push(...rows);
    this.#readingParts = false;
    this.update?.();
  };

  #moreNotes = async () => {
    this.#readingNotes = true;
    this.update?.();
    const rows = await this.model.warnings(this.ready.warnings + this.#notes.length);
    this.#readingNotes = false;
    if (!rows) return;
    this.#dismissedNotes = false;
    this.#notes.push(...rows);
    this.update?.();
  };

  #plate(plate: Plate, options: TemplateResult) {
    const selected = this.#selected === plate.id;
    const label = plate.name ? `Plate ${numberOf(plate)} ${plate.name}` : `Plate ${numberOf(plate)}`;
    return html`
      <div class="slicer-page-plate-row">
      <button type="button" class="slicer-page-plate" aria-pressed=${selected}
        aria-label=${label} @click=${() => this.select(plate.id)}>
        <span>${plate.name ? `${numberOf(plate)}　${plate.name}` : `Plate ${numberOf(plate)}`}</span>
        <span class="slicer-page-caption">${plate.items}</span>
        <span class="slicer-page-caption">${sliceStatus(this.server, plate.id)}</span>
      </button>${options}</div>
      ${selected ? this.#list(plate) : nothing}`;
  }

  #list(plate: Plate) {
    return html`
      <ul class="slicer-page-parts" aria-label="Parts on plate ${numberOf(plate)}" aria-busy=${this.#readingParts}>
        ${this.#parts.map(partRow)}
      </ul>
      ${
        this.#parts.length < plate.items && !this.#readingParts
          ? html`<button type="button" data-action="text" @click=${this.#moreParts}>Show more parts</button>`
          : nothing
      }`;
  }

  #dismissNotes = () => {
    this.#dismissedNotes = true;
    this.update?.();
  };
  #toggleButton(panel: Panel) {
    const shown = this.panels.shows(panel);
    return html`<button type="button" class="chip" data-panel=${panel} aria-expanded=${shown}
      @click=${() => this.toggle(panel)}>${shown ? "Hide" : "Show"} ${panel}</button>`;
  }

  #noticePanel() {
    return html`<div class="slicer-page-notices" aria-busy=${this.#readingNotes}>
      ${warningsFor(this.model, this.ready)?.banner() ?? nothing}
      ${this.#dismissedNotes ? nothing : notes(this.#notes, this.#dismissNotes)}
      ${
        this.#notes.length < this.ready.notes && !this.#readingNotes
          ? html`<button type="button" data-action="secondary" @click=${this.#moreNotes}>Show more notes</button>`
          : nothing
      }
    </div>`;
  }
  render(
    viewport: TemplateResult,
    download: TemplateResult | typeof nothing,
    totals: TemplateResult | typeof nothing,
    controls: PlateCommands,
  ) {
    const { selected: plate, model } = this;
    const saved = model.library?.saved;
    const plates = model.plates;
    return html`
      <div class="slicer-page-editor">
      <div class="slicer-page-tools" role="group" aria-label="Side panels">
        ${this.#toggleButton("plates")} ${this.#toggleButton("settings")}
      </div>
      <div class="slicer-page-workspace" ?data-plates=${this.panels.shows("plates")} ?data-settings=${this.panels.shows("settings")}>
        ${viewport}
        ${plate?.items === 0 ? html`<p class="slicer-page-empty-plate">Empty plate</p>` : nothing}
        ${
          this.panels.shows("plates")
            ? html`<section class="slicer-page-panel slicer-page-fades" aria-label="Plates and parts">
          <h2 class="slicer-page-name">Plates & parts</h2>
          ${repeat(
            plates,
            ({ id }) => id,
            (entry, index) => this.#plate(entry, controls.menu(entry, index, plates.length)),
          )}
          <button type="button" class="chip slicer-page-add-plate" aria-label="Add plate" @click=${controls.add}>+ Plate</button>
          ${totals}
          <div class="slicer-page-source">
            <span class="slicer-page-caption">Source</span>
            <p>${saved?.projectTitle ?? "Not supplied"}</p>
            <span class="slicer-page-caption">${saved ? `Revision ${saved.revision}` : "Local file"}</span>
          </div>
        </section>`
            : nothing
        }
        ${this.panels.shows("settings") ? sourceSettings(this.#settings, this.server, `${this.ready.format.toUpperCase()} · ${saved ? "Library revision" : "Local file"}`) : nothing}
        ${this.#noticePanel()}
        ${serverPanel(this.server, plate, download, plates)}
      </div>
      </div>
      <footer class="slicer-page-status">
        ${
          plate
            ? html`<span>Plate ${numberOf(plate)} ${plate.name ? ` / ${plate.name}` : nothing}</span>
          <span class="slicer-page-caption">${partCount(plate.items)}</span>`
            : nothing
        }
        <span class="slicer-page-caption">${this.ready.format.toUpperCase()} · This browser</span>
      </footer>`;
  }
}
