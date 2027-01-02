import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { localJobsFor } from "../../local/jobs";
import type { EditorPlateId } from "../../open/editor-document";
import type { OpenModel } from "../../open/open-model";
import type { Item } from "../../open/worker-side";
import type { PartControls } from "./part-controls";
import { partName } from "./part-dialogs";
import { plateDropHandlers, plateRowHeading } from "./part-row";
import type { PlateCommands } from "./plate-commands";
import type { Plates } from "./plates";
import { plateLabel, sliceStatus } from "./server-slice";

type Plate = OpenModel["plates"][number];
type Matches = Map<EditorPlateId, Item[]>;

function label(plate: Plate) {
  return plate.name ? `${plateLabel(plate.number)} · ${plate.name}` : plateLabel(plate.number);
}

function matchSummary(matches?: readonly Item[]) {
  if (!matches?.[0]) return nothing;
  return html`<p class="slicer-page-caption">${partName(matches[0])}${matches.length > 1 ? ` + ${matches.length - 1}` : ""}</p>`;
}

/** Search through the same bounded worker pages as the list, never fetching inactive geometry. */
export class PlateNavigator {
  #search: { query: string; matches: Matches; stamp: object; reading: boolean; failed: boolean } | undefined;

  constructor(private readonly view: Plates) {}

  clear() {
    this.#search = undefined;
  }

  #find = (query: string) => {
    const term = query.trim().toLowerCase();
    this.clear();
    if (term) void this.#scan(query, term);
    this.view.update?.();
  };

  async #scan(query: string, term: string) {
    const { model } = this.view;
    const matches: Matches = new Map();
    const search = { query, matches, stamp: model.editStamp, reading: true, failed: false };
    this.#search = search;
    for (const plate of model.plates) {
      const hits: Item[] = [];
      if (label(plate).toLowerCase().includes(term)) {
        matches.set(plate.id, hits);
        continue;
      }
      for (let offset = 0; offset < plate.items; ) {
        const rows = await model.items(plate.id, offset);
        if (search !== this.#search) return;
        if (!rows?.length) {
          search.failed = true;
          break;
        }
        hits.push(...rows.filter((row) => partName(row).toLowerCase().includes(term)));
        if (hits.length) matches.set(plate.id, hits);
        offset += rows.length;
      }
    }
    search.reading = false;
    this.view.update?.();
  }

  switcher() {
    const { selected, model, panels, select } = this.view;
    const plates = model.plates;
    const choose = ({ currentTarget }: Event) => {
      if (currentTarget instanceof HTMLSelectElement) select(plates[currentTarget.selectedIndex]?.id);
    };
    return html`<div class="slicer-page-switcher">
      <select class="text-field slicer-page-active-plate" aria-label="Active plate" @change=${choose}
        title=${selected ? label(selected) : nothing}>
        ${plates.map((plate) => html`<option value=${plate.id} .selected=${plate.id === selected?.id}>${label(plate)}</option>`)}
      </select>
      <button type="button" class="chip slicer-page-panel-toggle" data-panel="plates" aria-expanded=${panels.left === "plates"}
        aria-keyshortcuts="[" @click=${() => panels.toggle("plates")}>Plates & parts</button>
    </div>`;
  }

  #status() {
    const search = this.#search;
    if (!search) return nothing;
    if (search.reading) return html`<p role="status">Searching…</p>`;
    if (search.failed)
      return html`<p role="alert">Some parts couldn’t be searched.
      <button class="chip" type="button" @click=${() => this.#find(search.query)}>Retry</button></p>`;
    return search.matches.size ? nothing : html`<p role="status">No matching plates or parts.</p>`;
  }

  #entry(plate: Plate, controls: PlateCommands, parts: PartControls, active: boolean, count: number) {
    const { select } = this.view;
    const matches = this.#search?.matches.get(plate.id);
    if (this.#search && !matches) return nothing;
    const fill = active && plate.items ? (opener: HTMLElement) => parts.fill.open(plate, opener) : undefined;
    const { over, drop } = plateDropHandlers(parts, plate.id);
    return html`<div class="slicer-page-plate-row" @dragover=${over} @drop=${drop}>
      ${plateRowHeading(plate, active, () => select(plate.id), this.#sliceStatus(plate))}
      ${controls.menu(plate, plate.number - 1, count, fill)}</div>
      ${active ? this.view.list(plate, parts, matches?.length ? matches : undefined) : matchSummary(matches)}`;
  }

  #sliceStatus(plate: Plate) {
    const jobs = localJobsFor(this.view.model);
    const state = jobs.state(plate.id);
    if (state.status === "running") return state.percent === null ? "Loading engine" : `Slicing · ${state.percent}%`;
    if (state.status === "complete") return "Sliced on this device";
    if (jobs.previous(plate.id)) return "Out of date";
    if (state.status === "refused") return state.reason === "cancelled" ? "Canceled" : "Not sliced";
    return sliceStatus(this.view.server, plate.id);
  }

  render(controls: PlateCommands, parts: PartControls, totals: unknown) {
    const { model, selected, panels } = this.view;
    const plates = model.plates;
    const saved = model.library?.saved;
    if (this.#search && this.#search.stamp !== model.editStamp) this.clear();
    const input = (event: Event) => {
      if (event.currentTarget instanceof HTMLInputElement) this.#find(event.currentTarget.value);
    };
    return html`<section class="slicer-page-panel slicer-page-fades" aria-label="Plates and parts">
      <header class="slicer-page-panel-header"><h2 class="slicer-page-subtitle">Plates & parts</h2>
        <button class="chip" type="button" @click=${() => panels.toggle("plates")}>Close</button>
      </header>
      <input type="search" class="text-field" data-find-part aria-label="Find a plate or part"
        placeholder="Find a plate or part" .value=${this.#search?.query ?? ""} @input=${input}>
      ${this.#status()}
      ${repeat(
        plates,
        ({ id }) => id,
        (plate) => this.#entry(plate, controls, parts, selected?.id === plate.id, plates.length),
      )}
      <div class="slicer-page-plate-dialog-actions">
        ${controls.readOnly ? nothing : parts.add(selected)}
        <button type="button" class="chip slicer-page-add-plate" aria-label="Add plate"
          ?disabled=${controls.readOnly} @click=${controls.add}>+ Plate</button>
      </div>
      ${totals}
      <p class="slicer-page-caption slicer-page-source">Source · ${saved ? `${saved.projectTitle} / Revision ${saved.revision}` : "Local file"}</p>
    </section>`;
  }
}
