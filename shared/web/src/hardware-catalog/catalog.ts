import data from "./data.json";
import { partCatalog } from "./lookup";

const partKinds = ["nozzle", "plate", "hotend", "toolhead", "extruder", "material-system", "add-on"] as const;
const fitLevels = ["drop-in", "adapter", "printed-part", "not-compatible"] as const;
export type CatalogPartKind = (typeof partKinds)[number];
export type CatalogPartId = string;
export type CatalogPrinterId = string;
export type Millimetres = number;

export interface CatalogSize {
  readonly variant: string | null;
  readonly name: string | null;
  readonly nozzleDiameterMm: Millimetres | null;
  readonly plateFormat: string | null;
  readonly plateDimensions: { readonly widthMm: Millimetres | null; readonly depthMm: Millimetres | null } | null;
  readonly material: string | null;
  readonly flow: string | null;
}

interface CatalogFit {
  readonly printerId: CatalogPrinterId;
  readonly variant: string | null;
  readonly level: (typeof fitLevels)[number];
  readonly condition: string | null;
  readonly printerVariants: readonly string[];
  readonly positions: readonly number[];
  readonly maxUnits: number | null;
}

interface CatalogLimit {
  readonly name: string;
  readonly variant: string | null;
  readonly value: number | null;
  readonly maximum: number | null;
  readonly unit: string | null;
  readonly description: string | null;
  readonly condition: string | null;
}

interface CatalogStore {
  readonly storeId: string | null;
  readonly url: string;
  readonly variant: string | null;
  readonly region: string | null;
  readonly storeVariant: string | null;
}

export interface CatalogPart {
  readonly id: CatalogPartId;
  readonly name: string;
  readonly kind: CatalogPartKind;
  readonly brandId: string;
  readonly brand: string | null;
  readonly sizes: readonly CatalogSize[];
  readonly fit: readonly CatalogFit[];
  readonly limits: readonly CatalogLimit[];
  readonly stores: readonly CatalogStore[];
}

export interface FactoryFitting {
  readonly partId: CatalogPartId;
  readonly position: string;
  readonly nozzleDiameterMm: Millimetres | null;
  readonly material: string | null;
  readonly flow: string | null;
  readonly condition: string | null;
}

export interface FactorySetup {
  readonly printerId: CatalogPrinterId;
  readonly variant: string | null;
  readonly fittings: readonly FactoryFitting[];
}

export interface PartCatalog {
  readonly parts: readonly CatalogPart[];
  readonly factoryParts: readonly FactorySetup[];
}

function publishedValue<T extends string>(values: readonly T[], value: string): T {
  const published = values.find((known) => known === value);
  if (!published) throw new Error(`Unrecognized value in the bundled hardware catalog: ${value}`);
  return published;
}

/** One generated data module, composed once by Host for every release that uses it. */
export const hardwareCatalog: PartCatalog & {
  readonly version: string;
  readonly credits: typeof data.credits;
  readonly models: typeof data.models;
} = {
  ...data,
  parts: data.parts.map(({ kind, fit, ...part }) => ({
    ...part,
    kind: publishedValue(partKinds, kind),
    fit: fit.map(({ level, ...row }) => ({ ...row, level: publishedValue(fitLevels, level) })),
  })),
};

export const catalogParts = partCatalog(hardwareCatalog);
