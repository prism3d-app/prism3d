import type {
  CatalogPart,
  CatalogPartId,
  CatalogPartKind,
  CatalogPrinterId,
  CatalogSize,
  Millimetres,
  PartCatalog,
} from "./catalog";

type SizeFilter =
  | { readonly kind: "diameter"; readonly mm: Millimetres }
  | { readonly kind: "plate-format"; readonly id: string }
  | { readonly kind: "plate-dimensions"; readonly widthMm: Millimetres; readonly depthMm: Millimetres }
  | { readonly kind: "variant"; readonly id: string };

export interface PartSearch {
  readonly brand?: string;
  readonly kind?: CatalogPartKind;
  readonly size?: SizeFilter;
}

function matchesSize(size: CatalogSize, filter: SizeFilter) {
  switch (filter.kind) {
    case "diameter":
      return size.nozzleDiameterMm === filter.mm;
    case "plate-format":
      return size.plateFormat === filter.id;
    case "plate-dimensions":
      return size.plateDimensions?.widthMm === filter.widthMm && size.plateDimensions.depthMm === filter.depthMm;
    case "variant":
      return size.variant === filter.id;
    default: {
      const unhandled: never = filter;
      return unhandled;
    }
  }
}

function matches(part: CatalogPart, filter: PartSearch) {
  const { kind, size, brand } = filter;
  return (
    (!brand || part.brandId === brand || part.brand?.toLowerCase() === brand) &&
    (kind === undefined || part.kind === kind) &&
    (size === undefined || part.sizes.some((candidate) => matchesSize(candidate, size)))
  );
}

/** Query reference data only. Nothing is read from or written into workshop stock. */
export function partCatalog(release: PartCatalog) {
  return {
    search(filter: PartSearch) {
      const brand = filter.brand?.trim().toLowerCase();
      const normalized = { ...filter, ...(brand !== undefined && { brand }) };
      return release.parts.filter((part) => matches(part, normalized));
    },
    get: (id: CatalogPartId) => release.parts.find((part) => part.id === id) ?? null,
    // A missing exact setup is unknown. Never infer factory fittings from a compatible part.
    factorySetup: (printer: CatalogPrinterId, variant: string | null = null) =>
      release.factoryParts.find((setup) => setup.printerId === printer && setup.variant === variant) ?? null,
  };
}
