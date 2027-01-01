import { type CatalogModel, type CatalogOption, physicalTargetCatalog } from "./catalog";
import type { ValidationVolume } from "./reference-volume";

export interface PhysicalTargetSelection {
  readonly modelId: string;
  readonly surfaceId: string | null;
  readonly nozzleId: string | null;
}

const models = new Map(physicalTargetCatalog.models.map((model) => [model.id, model] as const));
const volumes = new Map<string, ValidationVolume>();
for (const { id, name, volume } of physicalTargetCatalog.models) {
  if (volume) volumes.set(id, { kind: "target", name, volume });
}

export function targetModel(modelId: string | undefined): CatalogModel | undefined {
  return modelId === undefined ? undefined : models.get(modelId);
}

export function targetVolume(modelId: string): ValidationVolume | null {
  return volumes.get(modelId) ?? null;
}

export function targetOption<T extends CatalogOption>(
  options: readonly T[] | undefined,
  id: string | null | undefined,
) {
  return id == null ? undefined : options?.find((entry) => entry.id === id);
}

/** Carry an explicit choice forward only if the same part is published as a fit. */
export function selectPrinter(model: CatalogModel, prior: PhysicalTargetSelection | null): PhysicalTargetSelection {
  return {
    modelId: model.id,
    surfaceId: targetOption(model.surfaces, prior?.surfaceId)?.id ?? null,
    nozzleId: targetOption(model.nozzles, prior?.nozzleId)?.id ?? null,
  };
}
