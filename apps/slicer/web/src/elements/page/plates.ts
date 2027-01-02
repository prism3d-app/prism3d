import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, nothing, type TemplateResult } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import type { OpenModel } from "../../open/open-model";
import { changedMembership, type PartMembership, samePartRows } from "../../open/part-membership";
import type { PlatePreview, SourceSettings } from "../../open/preview";
import type { Item, Notice, Ready } from "../../open/worker-side";
import { targetVolume } from "../../physical-target/selection";
import { profileVolume } from "../../server/choices";
import type { ServerSlice } from "../../server/slice";
import { screenPlate } from "./build-plate-view";
import type { HardwareControls } from "./hardware-controls";
import { notes } from "./notices";
import { warningsFor } from "./open-warnings";
import { Panels } from "./panels";
import type { PartControls } from "./part-controls";
import { partLockBadge, partRows, platePartList, plateStatus } from "./part-row";
import type { PlateCommands } from "./plate-commands";
import { PlateNavigator } from "./plate-navigator";
import type { ProcessCatalog } from "./process-fields";
import { ProcessPanel } from "./process-panel";
import { serverPanel } from "./server-slice";
import { printSettings, setup } from "./source-settings";
import { PlateVolumeFeedback } from "./volume-feedback";

type Plate = OpenModel["plates"][number];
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

export class Plates {
  #dismissedNotes = false;
  readonly #notes: Notice[] = [];
  #parts: Item[] = [];
  #selected: EditorPlateId | undefined;
  #membership: PartMembership | undefined;
  #readingParts = false;
  #readingNotes = false;
  #preview: PlatePreview | undefined;
  #previewMembership: PartMembership | undefined;
  readonly volume = new PlateVolumeFeedback();
  #settings: SourceSettings | undefined;
  #readingPreview = false;
  readonly panels = new Panels(() => this.update?.());
  readonly navigator = new PlateNavigator(this);
  #process: ProcessPanel | undefined;
  update: (() => void) | undefined;
  server: ServerSlice | undefined;

  constructor(
    readonly model: OpenModel,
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

  attachSettings(host: HTMLElement, runtime: BrowserRuntime, catalogs: readonly ProcessCatalog[]) {
    this.#process = new ProcessPanel(host, runtime, this.model, catalogs, this.panels, () => this.update?.());
  }

  clearPanels() {
    this.navigator.clear();
    this.#process?.close();
    this.#process = undefined;
  }

  updated(host: HTMLElement) {
    this.panels.updated(host);
    this.#process?.updated();
  }

  select = (plate: EditorPlateId | undefined) => {
    this.#process?.sync(plate);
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
  get buildPlate() {
    return screenPlate(this.model.physicalTarget);
  }
  get decoration() {
    const outside = this.#previewMembership === this.#membership ? this.volume.outside : undefined;
    return { outside, plate: this.buildPlate };
  }
  get selected() {
    return this.model.plates.find(({ id }) => id === this.#selected);
  }
  get browserAction() {
    return this.#process?.sliceAction(this.volume.pendingOrOutside);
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
    const target = this.model.physicalTarget;
    // The server's reference printer is unrelated to a pinned browser process.
    const fallback = this.#process?.pinned ? null : profileVolume(this.server?.choices.selected);
    const input = target ? targetVolume(target.modelId) : fallback;
    const check = plate && this.model.parts.volume.check(plate, input);
    this.volume.sync(check, () => this.update?.());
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
  list(plate: Plate, parts: PartControls, matches?: readonly Item[]) {
    const locks = this.model.parts.lockedParts(plate.id);
    const review = warningsFor(this.model, this.ready)?.open;
    const markers = { review, outside: this.volume.outside, materials: this.#process?.profiles.materials.rows() };
    const rows = partRows(matches ?? this.#parts, plate, parts, locks, markers);
    const more = !matches && this.#parts.length < plate.items && !this.#readingParts ? this.#moreParts : undefined;
    return platePartList({ plate, rows, reading: this.#readingParts, more });
  }
  #dismissNotes = () => {
    this.#dismissedNotes = true;
    this.update?.();
  };
  #lockBadge(plate: Plate | undefined) {
    if (!plate || this.#preview?.status !== "ready") return nothing;
    return partLockBadge(this.model.parts.lockedParts(plate.id).length);
  }

  #noticePanel(arrange: TemplateResult | typeof nothing, review = warningsFor(this.model, this.ready)) {
    return html`<div class="slicer-page-notices" aria-busy=${this.#readingNotes}>
      ${arrange}${review?.banner()}${review?.dialog()}
      ${this.#dismissedNotes ? nothing : notes(this.#notes, this.#dismissNotes)}
      ${
        this.#notes.length < this.ready.notes && !this.#readingNotes
          ? html`<button type="button" data-action="secondary" @click=${this.#moreNotes}>Show more notes</button>`
          : nothing
      }
    </div>`;
  }
  #printBar(
    plate: Plate | undefined,
    readOnly: boolean,
    parts: PartControls,
    download: TemplateResult | typeof nothing,
  ) {
    const selection = parts.placement?.summary;
    const actions = serverPanel(this.server, plate, download, this.model.plates);
    const panel = plate && this.#process ? this.#process.controls(plate.number, readOnly, selection) : undefined;
    return printSettings(this.model, this.panels, this.#settings, this.server, selection, actions, panel);
  }
  render(
    viewport: TemplateResult,
    download: TemplateResult | typeof nothing,
    totals: TemplateResult | typeof nothing,
    controls: PlateCommands,
    parts: PartControls,
    hardware: HardwareControls,
  ) {
    const { selected: plate, model, panels } = this;
    const full = panels.height === "full";
    if (panels.left !== "plates") this.navigator.clear();
    const status = html`${warningsFor(model, this.ready)?.shortcut()}${plate ? this.volume.status() : nothing}`;
    return html`
      <div class="slicer-page-editor">
      <div class="slicer-page-tools slicer-page-model-tools" role="group" aria-label="Plate tools" .inert=${full}>
        <button type="button" class="chip slicer-page-panel-toggle" data-panel="setup" aria-expanded=${panels.left === "setup"} aria-keyshortcuts="]"
          @click=${() => panels.toggle("setup")}>${panels.left === "setup" ? "Hide setup" : "Setup"}</button>
        ${parts.tools(plate, controls.readOnly)}${this.#process?.profiles.materials.paint(parts.placement?.summary)}
      </div>
      <div class="slicer-page-workspace" ?data-left=${!!panels.left} .inert=${full}>
        ${viewport}${this.navigator.switcher()}${this.#lockBadge(plate)}
        ${plate?.items === 0 ? html`<p class="slicer-page-empty-plate">Empty plate</p>` : nothing}
        ${panels.left === "plates" ? this.navigator.render(controls, parts, totals) : nothing}
        ${panels.left === "setup" ? setup(this.#settings, this.server, hardware.render(model, controls.readOnly, this.#settings?.bed), !!this.#process?.pinned, this.#process?.profiles, { model, readOnly: controls.readOnly }) : nothing}
        ${this.#noticePanel(parts.fill.notice(plate) ?? parts.arrange.notice(plate, controls.readOnly))}
      </div>
      ${this.#printBar(plate, controls.readOnly, parts, download)}
      </div>
      ${plateStatus(plate, this.ready.format, parts.placement?.lay.status, parts.orient.status, status)}`;
  }
}
