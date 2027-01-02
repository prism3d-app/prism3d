import { catalogParts } from "@prism3d/shared/hardware-catalog";
import { html } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { type CatalogFilters, type CatalogKindFilter, catalogKind, matchesKind } from "./catalog-facts";
import { partKinds } from "./part-kinds";

export const allCatalogParts: CatalogFilters = { kind: undefined, brand: undefined };

const kinds: readonly CatalogKindFilter[] = ["nozzle", "hotend", "plate", "toolhead", "material_system", "add_on"];

function kindChoices() {
  return kinds.map((id) => ({ id, label: id === "toolhead" ? "Toolhead or extruder" : partKinds[id].label }));
}

function brandChoices(kind: CatalogKindFilter | undefined) {
  const brands = new Map<string, string>();
  for (const part of catalogParts.search({})) {
    if (part.brand && matchesKind(catalogKind(part), kind)) brands.set(part.brandId, part.brand);
  }
  return [...brands].map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label));
}

function chooseCatalogKind(filters: CatalogFilters, kind: CatalogKindFilter | undefined): CatalogFilters {
  const brand = brandChoices(kind).some(({ id }) => id === filters.brand) ? filters.brand : undefined;
  return { kind, brand };
}

interface Choice<T> {
  readonly id: T;
  readonly label: string;
}

function filterRow<T extends string>(
  title: string,
  options: readonly Choice<T>[],
  selected: T | undefined,
  choose: (id: T | undefined) => void,
) {
  return html`<div class="printers-parts-catalog-filter" role="group" aria-label=${title}>
    <span class="printers-parts-hint">${title}</span>
    <div class="printers-parts-catalog-chips">
      <button class="chip" type="button" aria-pressed=${selected === undefined} @click=${() => choose(undefined)}>All</button>
      ${repeat(
        options,
        ({ id }) => id,
        ({ id, label }) => html`<button class="chip" type="button" aria-pressed=${selected === id}
          @click=${() => choose(id)}>${label}</button>`,
      )}
    </div>
  </div>`;
}

export function filterChips(filters: CatalogFilters, choose: (filters: CatalogFilters) => void) {
  return html`${filterRow("Kind", kindChoices(), filters.kind, (kind) => choose(chooseCatalogKind(filters, kind)))}
    ${filterRow("Brand", brandChoices(filters.kind), filters.brand, (brand) => choose({ ...filters, brand }))}`;
}
