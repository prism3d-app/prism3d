import { readShape } from "@prism3d/shared/cad/shape";
import type { PhysicalTargetSelection } from "../physical-target/selection";

const MAX_TARGET_ID_LENGTH = 256;
const stableId = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_TARGET_ID_LENGTH && value.trim().length > 0;
const optionId = (value: unknown): value is string | null => value === null || stableId(value);

export function readPhysicalTarget(value: unknown): PhysicalTargetSelection | undefined {
  const fields = readShape(value, { modelId: stableId, surfaceId: optionId, nozzleId: optionId });
  return fields.ok ? Object.freeze(fields.value) : undefined;
}

export function isPhysicalTargetSelection(value: unknown): value is PhysicalTargetSelection {
  return readPhysicalTarget(value) !== undefined;
}

export function samePhysicalTarget(a: PhysicalTargetSelection | null, b: PhysicalTargetSelection | null) {
  return a === b || (a?.modelId === b?.modelId && a?.surfaceId === b?.surfaceId && a?.nozzleId === b?.nozzleId);
}
