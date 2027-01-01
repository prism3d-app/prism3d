import { html, nothing } from "lit";
import type { CatalogModel, CatalogNozzle, CatalogOption, PointMm } from "../../physical-target/catalog";
import { physicalTargetCatalog } from "../../physical-target/catalog";
import { EDGE_MM } from "../../physical-target/footprint";

function dimensions(points: readonly PointMm[]) {
  const width = points.map(([x]) => x);
  const depth = points.map(([, y]) => y);
  return [Math.max(...width) - Math.min(...width), Math.max(...depth) - Math.min(...depth)] as const;
}

function sameSize(left: readonly [number, number], right: readonly [number, number]) {
  return left.every((size, axis) => Math.abs(size - (right[axis] ?? 0)) <= EDGE_MM);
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

export function choosePrinter(
  value: string,
  bed: readonly PointMm[] | undefined,
  selected: string | undefined,
  search: (text: string) => void,
  choose: (model: CatalogModel) => void,
  close: () => void,
) {
  const query = value.trim().toLowerCase();
  const candidates = physicalTargetCatalog.models.filter(({ name }) => name.toLowerCase().includes(query));
  const size = bed?.length ? dimensions(bed) : undefined;
  const matches = (model: CatalogModel) =>
    !!size && !!model.volume && sameSize(size, dimensions(model.volume.outlineMm));
  const option = (model: CatalogModel) =>
    choice(
      model.name,
      model.volume
        ? `${dimensions(model.volume.outlineMm).join(" × ")} × ${model.volume.heightMm} mm`
        : "Build volume not in the catalog",
      model.id === selected,
      () => choose(model),
    );
  const matching = candidates.filter(matches);
  return html`<h2 class="slicer-page-name">Choose a printer</h2>
    <input type="search" aria-label="Search printers" placeholder="Search printers" .value=${value} autofocus
      @input=${({ currentTarget }: Event) => {
        if (currentTarget instanceof HTMLInputElement) search(currentTarget.value);
      }}
      @keydown=${(event: KeyboardEvent) => {
        // A populated native search box otherwise consumes the first Escape.
        if (event.key !== "Escape" || event.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}>
    <div class="slicer-page-hardware-options">
      ${
        matching.length
          ? html`<span class="slicer-page-caption">Matches this file’s plate size</span>${matching.map(option)}
            <span class="slicer-page-caption">Other printers</span>`
          : nothing
      }
      ${candidates.length ? candidates.filter((model) => !matches(model)).map(option) : html`<p>No printers match.</p>`}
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
