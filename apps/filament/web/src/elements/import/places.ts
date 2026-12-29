import { html, nothing, type TemplateResult } from "lit";
import { counted } from "../../data/format";
import {
  createdName,
  type Draft,
  type Location,
  type PlaceChoice,
  type PlaceRef,
  type Preview,
  placeChoice,
  put,
} from "../../data/import";
import { stockLocations } from "../../data/import-tally";
import { HOLDING } from "../../data/spools";
import { capabilities } from "../../host";
import { banner } from "../../ui";
import { type Change, fieldValue } from "./controls";

export type Storage = {
  readonly places: readonly PlaceRef[];
  readonly status: "loading" | "ready" | "failed" | "stale";
  readonly retry: () => void;
};

type Choose = (text: string, choice: PlaceChoice) => void;
type Renaming = { readonly names: ReadonlySet<string>; readonly start: (text: string) => void };

export function placesStep(
  preview: Preview,
  draft: Draft,
  change: Change,
  storage: Storage,
  rename: Renaming,
  id: string,
) {
  const { not_placed: notPlaced } = preview.places;
  const locations = stockLocations(preview, draft);
  const stored = locations.filter((location) => location.kind !== "on_printer");
  const printers = locations.filter((location) => location.kind === "on_printer");
  const toCheck = stored.filter((location) => location.kind === "close").length;
  const choose: Choose = (text, choice) => change(({ places }) => ({ places: put(places, text, choice) }));
  return html`
    ${storageNotice(storage)}
    <section class="filament-import-card" aria-labelledby=${`${id}-places`}>
      <div class="filament-import-card-title">
        <h2 class="filament-import-card-heading" id=${`${id}-places`}>Places</h2>
        <small class="filament-import-detail">${counted(stored.length, "place", "places")} · ${toCheck} to check</small>
      </div>
      <small class="filament-import-detail">Exact matches keep their place. Other usable names create a shelf unless you choose Holding or existing storage.</small>
      ${stored.map((location) =>
        placeRow({
          location,
          choice: placeChoice(location, draft.places),
          storage: storage.places,
          choose,
          rename,
        }),
      )}
      <hr class="filament-import-divider" />
      ${
        notPlaced > 0
          ? html`
        <div class="filament-import-place">
          ${named("No location", counted(notPlaced, "spool", "spools"))}
          <small class="filament-import-detail">Go to Holding</small>
        </div>`
          : nothing
      }
      ${printers.length ? onPrinters(printers, storage.places, draft, change) : nothing}
    </section>`;
}

function storageNotice(storage: Storage) {
  if (storage.status === "loading") return html`<p class="filament-import-detail" role="status">Loading places…</p>`;
  if (storage.status !== "failed" && storage.status !== "stale") return nothing;
  const alert =
    storage.status === "stale"
      ? banner("Your places may be out of date.", "places-stale")
      : banner("Your spools could not be read. Reload the page to try again.", "places-unavailable");
  return html`${alert}
    <button class="pill secondary filament-inventory-pill filament-import-retry" type="button" @click=${storage.retry}>Retry places</button>`;
}

function named(title: string, detail: string) {
  return html`<div class="filament-import-row-name">
    <strong>${title}</strong>
    <small class="filament-import-detail">${detail}</small>
  </div>`;
}

type PlaceRow = {
  readonly location: Location;
  readonly choice: PlaceChoice;
  readonly storage: readonly PlaceRef[];
  readonly choose: Choose;
  readonly rename: Renaming;
};

function placeRow(row: PlaceRow) {
  const { location, storage } = row;
  const spools = counted(location.source_ids.length, "spool", "spools");
  if (location.kind === "yours")
    return html`
    <div class="filament-import-place">
      ${named(location.text, spools)}
      <small class="filament-import-detail">Same as your ${location.place.name}</small>
    </div>`;
  if (location.kind === "close") {
    const [only] = location.places;
    const near = only && location.places.length === 1 ? only.name : `${location.places.length} of yours`;
    const others = storage.filter((place) => !location.places.some((match) => match.code === place.code));
    return choosePlace({ ...row, storage: [...location.places, ...others] }, `${spools} · close to ${near}`);
  }
  const detail = location.create_name === null ? `${spools} · needs a different name to create a shelf` : spools;
  return choosePlace(row, detail);
}

/** A select's value is a place code, "new" to create a place, or "" for Holding. */
function selected(choice: PlaceChoice) {
  if ("not_placed" in choice) return "";
  return "place" in choice ? choice.place : "new";
}

function choiceOf(value: string): PlaceChoice {
  if (value === "new") return { create: true };
  return value ? { place: value } : { not_placed: true };
}

function placeSelect({ location, choose, choice }: PlaceRow, choices: readonly TemplateResult[]) {
  return html`<select class="filament-import-field filament-import-place-field" aria-label=${`Place for ${location.text}`}
    data-import-selection=${selected(choice)} @change=${(event: Event) => choose(location.text, choiceOf(fieldValue(event)))}>
    ${choices}
  </select>`;
}

const options = (places: readonly PlaceRef[]) =>
  places.map(({ code, name }) => html`<option value=${code}>${name}</option>`);

const holding = html`<option value="">${HOLDING}</option>`;

function newName({ location, choice, choose }: PlaceRow) {
  const name = "create" in choice ? (choice.name ?? "") : "";
  return html`<input class="filament-import-field" aria-label=${`New name for ${location.text}`}
    placeholder=${location.create_name ?? "New place name"} .value=${name} @input=${(event: Event) => {
      const name = fieldValue(event);
      choose(location.text, name.trim() ? { create: true, name } : { create: true });
    }} />`;
}

function choosePlace(row: PlaceRow, detail: string) {
  const { location, choice, storage, rename } = row;
  const picked = selected(choice);
  const editing = picked === "new" && (rename.names.has(location.text) || location.create_name === null);
  const name = createdName(location, choice) ?? location.create_name;
  const create = html`<option value="new">${name ? `A new place, ${name}` : "Create a place…"}</option>`;
  return html`
    <div class="filament-import-place">
      ${editing ? newName(row) : named(location.text, detail)}
      ${
        picked === "new" && !editing
          ? html`
        <button type="button" class="link-chip" aria-label=${`Rename ${location.text}`}
          @click=${() => rename.start(location.text)}>Rename</button>`
          : nothing
      }
      ${placeSelect(row, [create, holding, ...options(storage)])}
    </div>`;
}

function onPrinters(printers: readonly Location[], storage: readonly PlaceRef[], draft: Draft, change: Change) {
  const spools = printers.reduce((sum, location) => sum + location.source_ids.length, 0);
  const names = printers.map((location) => location.text).join(", ");
  const note = capabilities().printers ? " · Prism3D never puts an imported spool in an AMS" : "";
  return html`<div class="filament-import-place">
    ${named("On a printer in the file", `${counted(spools, "spool", "spools")} · ${names}${note}`)}
    <select class="filament-import-field filament-import-place-field" aria-label="Place for spools on a printer"
      data-import-selection=${draft.onPrinter}
      @change=${(event: Event) => change({ onPrinter: fieldValue(event) })}>
      ${holding}
      ${options(storage)}
    </select>
  </div>`;
}
