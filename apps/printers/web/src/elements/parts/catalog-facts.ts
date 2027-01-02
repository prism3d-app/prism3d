import {
  type CatalogPart,
  type CatalogPartKind,
  type CatalogSize,
  catalogParts,
  hardwareCatalog,
} from "@prism3d/shared/hardware-catalog";
import type { IndividualPart, PartKind } from "./individual-api";
import { partKinds } from "./part-kinds";

const storedKind: Record<CatalogPartKind, PartKind> = {
  nozzle: "nozzle",
  plate: "plate",
  hotend: "hotend",
  toolhead: "toolhead",
  extruder: "extruder",
  "material-system": "material_system",
  "add-on": "add_on",
};

const models = new Map(hardwareCatalog.models.map(({ id, name }) => [id, name]));

export function catalogKind(part: CatalogPart) {
  return storedKind[part.kind];
}

export function catalogTitle(part: CatalogPart) {
  return part.brand && !part.name.toLowerCase().startsWith(part.brand.toLowerCase())
    ? `${part.brand} · ${part.name}`
    : part.name;
}

function label(value: string) {
  return value.replaceAll(/[-_]/g, " ");
}

/** Persist the selected dimensions/variant, never its ordinal in a release. */
export function sizeKey(size: CatalogSize) {
  const { variant, nozzleDiameterMm, plateFormat, plateDimensions, material, flow } = size;
  return JSON.stringify([
    variant,
    nozzleDiameterMm,
    plateFormat,
    plateDimensions?.widthMm ?? null,
    plateDimensions?.depthMm ?? null,
    material,
    flow,
  ]);
}

export function sizeName(size: CatalogSize) {
  const { name, nozzleDiameterMm, plateFormat, plateDimensions, variant } = size;
  if (name) return name;
  if (nozzleDiameterMm !== null) return `${nozzleDiameterMm} mm`;
  if (plateDimensions?.widthMm && plateDimensions.depthMm) {
    return `${plateDimensions.widthMm} × ${plateDimensions.depthMm} mm`;
  }
  return label(plateFormat ?? variant ?? "Unspecified size");
}

export function choices(part: CatalogPart) {
  return part.sizes.map((size) => {
    const name = sizeName(size);
    const duplicate = part.sizes.some((other) => other !== size && sizeName(other) === name);
    const qualifiers = [size.variant, size.material, size.flow].filter((value) => value !== null).map(label);
    return { id: sizeKey(size), name: duplicate ? [name, ...qualifiers].join(" · ") : name };
  });
}

function indexed(part: CatalogPart) {
  const sizes = part.sizes.flatMap((size) => [sizeName(size), size.material, size.flow]);
  return [part.name, part.brand, part.kind, partKinds[catalogKind(part)].label, ...sizes].join(" ").toLowerCase();
}

export type CatalogKindFilter = Exclude<PartKind, "extruder" | "other">;

export interface CatalogFilters {
  readonly kind: CatalogKindFilter | undefined;
  readonly brand: string | undefined;
}

export function matchesKind(kind: PartKind, filter: CatalogKindFilter | undefined) {
  return filter === undefined || filter === (kind === "extruder" ? "toolhead" : kind);
}

export function searchParts(input: string, { kind, brand }: CatalogFilters, linkedKind?: PartKind) {
  const tokens = input
    .trim()
    .toLowerCase()
    .replaceAll(/(\d),(?=\d)/g, "$1.")
    .split(/[\s-]+/)
    .filter(Boolean);
  return catalogParts
    .search({})
    .filter((part) => linkedKind === undefined || catalogKind(part) === linkedKind)
    .filter((part) => matchesKind(catalogKind(part), kind))
    .filter((part) => brand === undefined || part.brandId === brand)
    .filter((part) => tokens.every((token) => indexed(part).includes(token)));
}

export function reference(details: IndividualPart["details"]) {
  const part = details.catalog_entry ? catalogParts.get(details.catalog_entry) : null;
  const size = part?.sizes.find((candidate) => sizeKey(candidate) === details.catalog_size);
  return { part, size };
}

type Fit = CatalogPart["fit"][number];
const applies = (variant: string | null, size?: CatalogSize) => variant === null || variant === size?.variant;
const modelName = (id: string) => models.get(id) ?? id;

function unrestricted(row: Fit) {
  return (
    row.level === "drop-in" &&
    !row.condition &&
    !row.printerVariants.length &&
    !row.positions.length &&
    row.maxUnits === null
  );
}

export function catalogFit(part: CatalogPart, size?: CatalogSize) {
  return [
    ...new Set(
      part.fit
        .filter((row) => applies(row.variant, size) && unrestricted(row))
        .map(({ printerId }) => modelName(printerId)),
    ),
  ];
}

type Fact = readonly [label: string, value: string | null];
function limitFact({ name, value, maximum, unit, condition, description }: CatalogPart["limits"][number]): Fact {
  const limit = maximum ?? value;
  const title = name === "max_nozzle" ? "Highest temperature" : label(name);
  if (limit === null) return [title, description];
  const displayUnit = unit === "degC" ? "°C" : unit;
  return [title, [String(limit), displayUnit, condition ? `(${condition})` : null].filter(Boolean).join(" ")];
}

export function catalogFacts(part: CatalogPart, size: CatalogSize | undefined): Fact[] {
  const limits = part.limits.filter(({ variant }) => applies(variant, size)).map(limitFact);
  const fit = catalogFit(part, size);
  const restrictions = part.fit.filter((row) => applies(row.variant, size) && !unrestricted(row)).map(fitNote);
  return [
    ["Size", size ? sizeName(size) : null],
    ["Material", size?.material ? label(size.material) : null],
    ["Fits", fit.length ? fit.join(", ") : "No drop-in fit listed"],
    ...restrictions,
    ...limits,
    ["Flow", size?.flow ? label(size.flow) : null],
  ];
}

function fitNote({ printerId, level, condition, printerVariants, positions, maxUnits }: Fit): Fact {
  const details = [
    condition ?? label(level),
    printerVariants.length ? `variants: ${printerVariants.join(", ")}` : null,
    positions.length ? `positions: ${positions.join(", ")}` : null,
    maxUnits === null ? null : `up to ${maxUnits}`,
  ];
  return ["Fit note", `${modelName(printerId)}: ${details.filter(Boolean).join(" · ")}`];
}

export function catalogPartName(part: CatalogPart, size: CatalogSize | undefined) {
  const name = size ? sizeName(size) : "";
  return name && !part.name.toLowerCase().includes(name.toLowerCase()) ? `${part.name} · ${name}` : part.name;
}
