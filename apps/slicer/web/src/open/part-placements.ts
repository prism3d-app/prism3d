import { isRecord } from "@prism3d/shared/cad/shape";
import type { Transform } from "@prism3d/shared/viewport";
import { IDENTITY } from "../../../../../shared/web/src/viewport/geometry";
import type { PartRef } from "./part-membership";

/** A plate-local correction applied after the occurrence's immutable source placement. */
export interface PartPlacement {
  readonly part: PartRef;
  readonly transform: Transform;
}

export function partKey({ source, plate, index, copy }: PartRef) {
  return copy === undefined ? `${source}:${plate}:${index}` : `copy:${copy}:${source}:${plate}:${index}`;
}

export function samePart(a: PartRef, b: PartRef) {
  return a.source === b.source && a.plate === b.plate && a.index === b.index && a.copy === b.copy;
}

export function partIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isPartRef(value: unknown): value is PartRef {
  if (!isRecord(value)) return false;
  const { source, plate, index, copy } = value;
  return partIndex(source) && positiveIndex(plate) && partIndex(index) && (copy === undefined || positiveIndex(copy));
}

function positiveIndex(value: unknown) {
  return partIndex(value) && value > 0;
}

function sameTransform(a: Transform, b: Transform) {
  return a.every((axis, i) => axis.every((coordinate, j) => coordinate === b[i]?.[j]));
}

function triple(value: unknown) {
  if (!Array.isArray(value) || value.length !== 3) return false;
  for (const coordinate of value) {
    if (typeof coordinate !== "number" || Math.abs(coordinate) > 10_000_000 || !Number.isFinite(coordinate))
      return false;
  }
  return true;
}

export function isPlacement(value: unknown): value is PartPlacement {
  if (!isRecord(value) || !isPartRef(value["part"])) return false;
  const transform = value["transform"];
  return Array.isArray(transform) && transform.length === 4 && [...transform].every(triple);
}

export function replacePlacements(
  starting: readonly PartPlacement[] | undefined,
  replacements: readonly PartPlacement[],
): readonly PartPlacement[] | undefined {
  const current = new Map(starting?.map((entry) => [partKey(entry.part), entry]));
  let changed = false;
  for (const entry of replacements) {
    const key = partKey(entry.part);
    const before = current.get(key)?.transform ?? IDENTITY;
    if (sameTransform(before, entry.transform)) continue;
    changed = true;
    if (sameTransform(IDENTITY, entry.transform)) current.delete(key);
    else current.set(key, structuredClone(entry));
  }
  return changed ? Array.from(current.values()) : undefined;
}
