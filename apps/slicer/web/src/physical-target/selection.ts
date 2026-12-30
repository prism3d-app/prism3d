import {
  type CatalogModel,
  type NozzleDiameterMicrons,
  type PrinterModelId,
  physicalTargetCatalog,
  type SurfaceId,
} from "./catalog";

export interface PhysicalTargetSelection {
  readonly modelId: PrinterModelId | null;
  readonly surfaceId: SurfaceId | null;
  readonly nozzleDiameterMicrons: NozzleDiameterMicrons | null;
  readonly nozzleMaterial: string | null;
  readonly nozzleFlow: string | null;
}

type Nozzle = CatalogModel["nozzles"][number];

type TargetValidation =
  | {
      readonly status: "ready";
      readonly model: CatalogModel;
      readonly surface: CatalogModel["surfaces"][number];
      readonly nozzle: Nozzle;
    }
  | { readonly status: "unknown" | "unsupported"; readonly field: "model" | "surface" | "nozzle" };

function resolveNozzle(
  nozzles: readonly Nozzle[],
  { nozzleDiameterMicrons, nozzleMaterial, nozzleFlow }: PhysicalTargetSelection,
): Nozzle | "unknown" | "unsupported" {
  if (nozzleDiameterMicrons === null || nozzleMaterial === null || nozzleFlow === null) {
    return "unknown";
  }
  const nozzle = nozzles.find(
    ({ diameterMicrons, material, flow }) =>
      diameterMicrons === nozzleDiameterMicrons && material === nozzleMaterial && flow === nozzleFlow,
  );
  return nozzle ?? "unsupported";
}

/** Validate a manual selection without replacing missing or incompatible values with defaults. */
export function validatePhysicalTarget(selection: PhysicalTargetSelection): TargetValidation {
  const { modelId, surfaceId } = selection;
  if (modelId === null) return { status: "unknown", field: "model" };
  const model = physicalTargetCatalog.models.find(({ id }) => id === modelId);
  if (!model) return { status: "unsupported", field: "model" };

  if (surfaceId === null) return { status: "unknown", field: "surface" };
  const surface = model.surfaces.find(({ id }) => id === surfaceId);
  if (!surface) return { status: "unsupported", field: "surface" };

  const nozzle = resolveNozzle(model.nozzles, selection);
  return typeof nozzle === "string" ? { status: nozzle, field: "nozzle" } : { status: "ready", model, surface, nozzle };
}
