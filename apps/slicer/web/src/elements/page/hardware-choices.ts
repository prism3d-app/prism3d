import { html, nothing } from "lit";
import type { CatalogModel, CatalogNozzle, CatalogOption, PointMm } from "../../physical-target/catalog";
import { physicalTargetCatalog } from "../../physical-target/catalog";
import { EDGE_MM } from "../../physical-target/footprint";

function dimensions(points: readonly PointMm[]) {
  const width = points.map(([x]) => x);
  const depth = points.map(([, y]) => y);
  return [Math.max(...width) - Math.min(...width), Math.max(...depth) - Math.min(...depth)] as const;
}

function matchesPlate(size: readonly [number, number] | undefined, model: CatalogModel) {
  if (!size || !model.volume) return false;
  const outline = dimensions(model.volume.outlineMm);
  return size.every((length, axis) => Math.abs(length - (outline[axis] ?? 0)) <= EDGE_MM);
}

function choice(name: string, detail: string | null, selected: boolean, choose: () => void) {
  return html`<button type="button" class="slicer-page-hardware-choice" aria-pressed=${selected} @click=${choose}>
    <span>${name}</span>${detail ? html`<span class="slicer-page-caption">${detail}</span>` : nothing}
  </button>`;
}

function back(close: () => void, label = "Back") {
  return html`<button type="button" class="chip" @click=${close}>${label}</button>`;
}

function catalogCredits() {
  const { version, credits } = physicalTargetCatalog;
  return html`<details class="slicer-page-caption">
    <summary>Catalog credits</summary>
    <p>Prism3D Hardware Catalog ${version} · ${credits.license}</p>
    <p>${credits.attribution}</p>
    <ul>${credits.sources.map(({ name, credit }) => html`<li>${name} — ${credit}</li>`)}</ul>
    <p class="slicer-page-hardware-license">${credits.licenseText}</p>
  </details>`;
}

export interface PrinterFilter {
  readonly query: string;
  readonly brandId: string | null;
}

const brands = new Map(physicalTargetCatalog.models.map(({ brand }) => [brand.id, brand.name]));

function brandChips(filter: PrinterFilter, update: (next: PrinterFilter) => void) {
  const chip = (id: string | null, name: string) => html`
    <button type="button" class="chip" aria-pressed=${filter.brandId === id}
      @click=${() => update({ ...filter, brandId: id })}>${name}</button>`;
  return html`<div class="slicer-page-hardware-brands" role="group" aria-label="Printer brand">
    ${chip(null, "All")}${Array.from(brands, ([id, name]) => chip(id, name))}
  </div>`;
}

function printerGroups(filter: PrinterFilter, bed: readonly PointMm[] | undefined) {
  const query = filter.query.trim().toLowerCase();
  const size = bed?.length ? dimensions(bed) : undefined;
  const matching: CatalogModel[] = [];
  const others: CatalogModel[] = [];
  for (const model of physicalTargetCatalog.models) {
    if (filter.brandId !== null && model.brand.id !== filter.brandId) continue;
    if (!model.name.toLowerCase().includes(query)) continue;
    if (matchesPlate(size, model)) matching.push(model);
    else others.push(model);
  }
  return { matching, others };
}

function printerResults(
  filter: PrinterFilter,
  bed: readonly PointMm[] | undefined,
  selected: string | undefined,
  choose: (model: CatalogModel) => void,
) {
  const { matching, others } = printerGroups(filter, bed);
  if (!matching.length && !others.length) return html`<p role="status">No printers match.</p>`;
  const option = (model: CatalogModel) =>
    choice(
      model.name,
      model.volume
        ? `${dimensions(model.volume.outlineMm).join(" × ")} × ${model.volume.heightMm} mm`
        : "Build volume not in the catalog",
      model.id === selected,
      () => choose(model),
    );
  return html`
    ${matching.length ? html`<h3 class="slicer-page-hardware-heading">Matches this file’s plate size</h3>` : nothing}
    ${matching.map(option)}
    ${matching.length && others.length ? html`<h3 class="slicer-page-hardware-heading">Other printers</h3>` : nothing}
    ${others.map(option)}`;
}

export function choosePrinter(
  filter: PrinterFilter,
  bed: readonly PointMm[] | undefined,
  selected: string | undefined,
  update: (next: PrinterFilter) => void,
  choose: (model: CatalogModel) => void,
  close: () => void,
) {
  // showModal focuses the first field. An autofocus attribute would refocus it on every chip update.
  return html`<h2 class="slicer-page-name">Choose a printer</h2>
    <input type="search" class="text-field" aria-label="Search printers" placeholder="Search printers" .value=${filter.query}
      @input=${({ currentTarget }: Event) => {
        if (currentTarget instanceof HTMLInputElement) update({ ...filter, query: currentTarget.value });
      }}
      @keydown=${(event: KeyboardEvent) => {
        // A populated native search box otherwise consumes the first Escape.
        if (event.key !== "Escape" || event.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}>
    ${brandChips(filter, update)}
    <div class="slicer-page-hardware-options">
      ${printerResults(filter, bed, selected, choose)}
    </div>${back(close)}${catalogCredits()}`;
}

export function chooseSurface(
  surfaces: readonly CatalogOption[],
  selected: string | null,
  choose: (id: string | null) => void,
  close: () => void,
) {
  return html`<h2 class="slicer-page-name" tabindex="-1" .autofocus=${true}>Build plate</h2>
    <p class="slicer-page-caption">Choose the physical plate fitted to your printer.</p>
    <div class="slicer-page-hardware-options">
      ${surfaces.map(({ id, name }) => choice(name, null, selected === id, () => choose(id)))}
      ${choice("I don’t know", surfaces.length ? null : "No compatible plates are listed in the catalog.", selected === null, () => choose(null))}
    </div>${back(close)}`;
}

export function nozzleSize(microns: number) {
  return `${microns / 1_000} mm`;
}

export function chooseNozzle(
  nozzles: readonly CatalogNozzle[],
  size: number | undefined,
  selected: string | null,
  changeSize: (diameter: number) => void,
  choose: (id: string | null) => void,
  close: () => void,
) {
  const sizes = [...new Set(nozzles.map(({ diameterMicrons }) => diameterMicrons))].sort((a, b) => a - b);
  const diameter = size ?? sizes[0];
  return html`<h2 class="slicer-page-name" tabindex="-1" .autofocus=${diameter === undefined}>Nozzle</h2>
    ${
      sizes.length
        ? html`<span class="slicer-page-caption">Size</span>
          <div class="slicer-page-hardware-sizes" role="group" aria-label="Nozzle size">
            ${sizes.map(
              (
                value,
              ) => html`<button type="button" class="chip slicer-page-hardware-size" aria-pressed=${diameter === value}
                ?autofocus=${diameter === value} @click=${() => changeSize(value)}>${nozzleSize(value)}</button>`,
            )}
          </div><span class="slicer-page-caption">Type</span>`
        : nothing
    }
    <div class="slicer-page-hardware-options">
      ${nozzles
        .filter((nozzle) => nozzle.diameterMicrons === diameter)
        .map(({ id, name, material, flow }) =>
          choice(name, [material, flow].filter(Boolean).join(" · ") || "Type not in the catalog", selected === id, () =>
            choose(id),
          ),
        )}
      ${choice("I don’t know", sizes.length ? null : "No compatible nozzle sizes are listed in the catalog.", selected === null, () => choose(null))}
    </div>${back(close, "Done")}`;
}
