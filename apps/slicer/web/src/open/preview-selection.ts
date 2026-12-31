import { isRecord } from "@prism3d/shared/cad/shape";
import type { Bounds, ViewBody } from "@prism3d/shared/viewport";
import { label } from "./model-summary";
import type { PartRef } from "./part-membership";
import { isPartRef, partKey, samePart } from "./part-placements";
import type { Draw } from "./preview-occurrences";

/** A consecutive range of draw bodies belonging to one editable build occurrence. */
export interface PreviewOccurrence {
  readonly part: PartRef;
  readonly name: string | null;
  readonly bounds: Bounds;
  readonly start: number;
  readonly end: number;
}

export class PreviewSelection {
  readonly occurrences: PreviewOccurrence[] = [];

  add(row: Draw, index: number, bounds: Bounds, union: (a: Bounds, b: Bounds) => Bounds) {
    const part = row.part;
    if (!part) return;
    const last = this.occurrences.at(-1);
    const end = index + 1;
    if (last && last.end === index && samePart(last.part, part)) {
      this.occurrences[this.occurrences.length - 1] = { ...last, bounds: union(last.bounds, bounds), end };
    } else this.occurrences.push({ part, name: label(row.name), bounds, start: index, end });
  }
}

function offset(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function group(value: unknown, limit: number, bounds: (value: unknown) => boolean): value is PreviewOccurrence {
  if (!isRecord(value)) return false;
  const { part, start, end, name } = value;
  return (
    validName(name) &&
    isPartRef(part) &&
    offset(start) &&
    offset(end) &&
    start < end &&
    end <= limit &&
    bounds(value["bounds"])
  );
}

function validName(name: unknown) {
  return name === null || (typeof name === "string" && label(name) === name);
}
export function validSelection(value: unknown, bodies: readonly ViewBody[], bounds: (value: unknown) => boolean) {
  if (!Array.isArray(value) || value.length > bodies.length) return false;
  const keys = new Set<string>();
  let cursor = 0;
  for (const row of value) {
    if (!group(row, bodies.length, bounds) || row.start < cursor) return false;
    const key = partKey(row.part);
    if (keys.has(key)) return false;
    keys.add(key);
    cursor = row.end;
  }
  return true;
}
