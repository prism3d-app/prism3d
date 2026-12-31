import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { EditorPlateId } from "../../open/editor-document";
import type { OpenModel } from "../../open/open-model";
import { changedMembership, type PartMembership, samePartRows } from "../../open/part-membership";
import { partKey } from "../../open/part-placements";
import type { VolumeCheck } from "../../open/plate-volume";
import type { PlatePreview, SourceSettings } from "../../open/preview";
import type { VolumeFit } from "../../open/volume-projection";
import type { Item, Notice, Ready } from "../../open/worker-side";
import { profileVolume } from "../../server/choices";
import type { ServerSlice } from "../../server/slice";
import { notes, partCount } from "./notices";
import { warningsFor } from "./open-warnings";
import { type Panel, Panels } from "./panels";
import type { PartControls } from "./part-controls";
import { partRow, plateDropHandlers } from "./part-row";
import type { PlateCommands } from "./plate-commands";
import { serverPanel, sliceStatus } from "./server-slice";
import { sourceSettings } from "./source-settings";
import { volumeStatus } from "./volume-feedback";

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

class Plates {
  #dismissedNotes = false;
  readonly #notes: Notice[] = [];
  #parts: Item[] = [];
  #selected: EditorPlateId | undefined;
  #membership: PartMembership | undefined;
  #readingParts = false;
  #readingNotes = false;
  #preview: PlatePreview | undefined;
  #previewMembership: PartMembership | undefined;
  #volume: VolumeCheck | undefined;
  #fit: VolumeFit | undefined;
  #outside: ReadonlySet<string> | undefined;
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
    this.select(plates.some(({ id }) => id === this.#selected) ? this.#selected : plates[0]?.id);
    this.update?.();
  }

  select = (plate: EditorPlateId | undefined) => {
    const membership = plate && this.model.parts.membership(plate);
    const samePlate = this.#selected === plate;
    if (samePlate && this.#membership === membership) return this.syncVolume();
    const sameRows = samePlate && samePartRows(this.#membership, membership);
    if (!sameRows) this.#parts = [];
    else if (this.#readingParts) this.#parts = this.#parts.slice();
    this.#selected = plate;
    this.#membership = membership;
    this.#readingParts = false;
    if (!samePlate) {
      this.#preview = this.#settings = undefined;
      this.#previewMembership = undefined;
      this.server?.selectPlate(plate);
    }
    void this.#readPreview();
    this.syncVolume();
    void this.#moreParts();
    this.update?.();
  };

  get preview() {
    return this.#preview;
  }
  get fit() {
    return this.#fit;
  }
  get outsideForPreview() {
    return this.#previewMembership === this.#membership ? this.#outside : undefined;
  }
  get volumePendingOrOutside() {
    return Boolean(this.#volume?.input && (!this.#fit || this.#fit.outside.length));
  }
  get selected() {
    return this.model.plates.find(({ id }) => id === this.#selected);
  }
  get hasPartEdits() {
    return this.#membership && changedMembership(this.#membership);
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
    const membership = this.#membership;
    if (!plate || this.#readingPreview) return;
    this.#readingPreview = true;
    const answer = await this.model.preview(plate);
    this.#readingPreview = false;
    // A single bounded geometry copy may be in flight. Skip intermediate plate clicks.
    if (plate !== this.#selected || membership !== this.#membership) return this.#readPreview();
    if (!answer) return;
    this.#settings = answer.settings;
    this.#preview = answer.result;
    this.#previewMembership = membership;
    this.update?.();
  }

  syncVolume() {
    const plate = this.#selected;
    if (!plate) return;
    const check = this.model.parts.volume.check(plate, profileVolume(this.server?.choices.selected));
    if (check === this.#volume) return;
    this.#volume = check;
    this.#fit = this.#outside = undefined;
    void check.result.then((fit) => {
      if (this.#volume !== check || !check.current()) return;
      this.#fit = fit;
      this.#outside = fit && new Set(fit.outside.map(({ part }) => partKey(part)));
      this.update?.();
    });
  }

  toggle(panel: Panel | "both") {
    if (panel === "both") this.panels.toggleAll();
    else this.panels.toggle(panel);
    this.update?.();
  }

  #moreParts = async () => {
    const parts = this.#parts;
    if (!this.#selected || this.#readingParts || parts.length >= (this.selected?.items ?? 0)) return;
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

  #plate(plate: Plate, options: TemplateResult, parts: PartControls) {
    const selected = this.#selected === plate.id;
    const label = plate.name ? `Plate ${numberOf(plate)} ${plate.name}` : `Plate ${numberOf(plate)}`;
    const { over, drop } = plateDropHandlers(parts, plate.id);
    return html`
      <div class="slicer-page-plate-row" @dragover=${over} @drop=${drop}>
      <button type="button" class="slicer-page-plate" aria-pressed=${selected}
        aria-label=${label} aria-describedby=${plate.locked ? `${plate.id}-lock` : nothing}
        @click=${() => this.select(plate.id)}>
        <span>${plate.name ? `${numberOf(plate)}　${plate.name}` : `Plate ${numberOf(plate)}`}</span>
        <span class="slicer-page-caption" id=${plate.locked ? `${plate.id}-lock` : nothing}>${plate.locked ? "Locked" : plate.items}</span>
        <span class="slicer-page-caption">${sliceStatus(this.server, plate.id)}</span>
      </button>${options}</div>
      ${selected ? this.#list(plate, parts) : nothing}`;
  }

  #list(plate: Plate, parts: PartControls) {
    return html`
      <ul class="slicer-page-parts" aria-label="Parts on plate ${numberOf(plate)}" aria-busy=${this.#readingParts}>
        ${repeat(
          this.#parts,
          (row) => (row.ref ? partKey(row.ref) : row.index),
          (row) =>
            partRow(
              row,
              plate,
              parts,
              warningsFor(this.model, this.ready)?.open,
              row.ref && this.#outside?.has(partKey(row.ref)),
            ),
        )}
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

  #noticePanel(review = warningsFor(this.model, this.ready)) {
    return html`<div class="slicer-page-notices" aria-busy=${this.#readingNotes}>
      ${review?.banner()}${review?.dialog()}
      ${this.#dismissedNotes ? nothing : notes(this.#notes, this.#dismissNotes)}
      ${
        this.#notes.length < this.ready.notes && !this.#readingNotes
          ? html`<button type="button" data-action="secondary" @click=${this.#moreNotes}>Show more notes</button>`
          : nothing
      }
    </div>`;
  }

  #statusBar(plate: Plate | undefined) {
    return html`<footer class="slicer-page-status">
      ${
        plate
          ? html`<span>Plate ${numberOf(plate)} ${plate.name ? ` / ${plate.name}` : nothing}</span>
        <span class="slicer-page-caption">${partCount(plate.items)}</span>`
          : nothing
      }
      <span class="slicer-page-caption">${this.ready.format.toUpperCase()} · This browser</span>${warningsFor(this.model, this.ready)?.shortcut()}
      ${plate ? volumeStatus(this.#volume?.input ?? null, this.#fit) : nothing}
    </footer>`;
  }
  render(
    viewport: TemplateResult,
    download: TemplateResult | typeof nothing,
    totals: TemplateResult | typeof nothing,
    controls: PlateCommands,
    parts: PartControls,
  ) {
    const { selected: plate, model } = this;
    const saved = model.library?.saved;
    const plates = model.plates;
    return html`
      <div class="slicer-page-editor">
      <div class="slicer-page-tools" role="group" aria-label="Plate tools">${this.#toggleButton("plates")} ${parts.placement?.tools(parts.duplicate(plate))} ${this.#toggleButton("settings")}</div>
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
            (entry, index) => this.#plate(entry, controls.menu(entry, index, plates.length), parts),
          )}
          <div class="slicer-page-plate-dialog-actions">
            ${parts.add(plate)}
            <button type="button" class="chip slicer-page-add-plate" aria-label="Add plate" @click=${controls.add}>+ Plate</button>
          </div>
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
      ${this.#statusBar(plate)}`;
  }
}
