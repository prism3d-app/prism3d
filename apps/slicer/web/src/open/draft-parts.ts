import { isRecord, oneOf, readShape } from "@prism3d/shared/cad/shape";
import { isDraftValues } from "../settings/draft-fields";
import type { Plate } from "./editor-document";
import { sameValues } from "./editor-plan";
import { belongsToOriginal, containsPart, type PartRef } from "./part-membership";
import { isPartRef, partKey, samePart } from "./part-placements";
import { type PartSetting, processPart } from "./part-plan";
import type { Overrides } from "./plate-input";

export type DraftPart = Pick<PartSetting, "ref" | "values">;
export const isPartKey = oneOf("walls", "density", "top", "bottom", "pattern", "width");

export function isPartValues(value: unknown): value is DraftPart["values"] {
  if (!isDraftValues(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every(isPartKey);
}

// Structured clone drops extra properties on Maps and other built-in objects.
function plain(value: unknown) {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function occurrence(value: unknown): value is PartRef {
  if (!isPartRef(value) || !plain(value)) return false;
  const keys = Object.keys(value);
  const fields = value.copy === undefined ? ["source", "plate", "index"] : ["source", "plate", "index", "copy"];
  return keys.length === fields.length && fields.every((field) => keys.includes(field));
}

export function isDraftPart(value: unknown): value is DraftPart {
  return plain(value) && readShape(value, { ref: occurrence, values: isPartValues }).ok;
}

function validDraftPlate({ sourceNumber, membership, draftParts }: Plate, seen: Set<string>) {
  if (!draftParts) return true;
  if (!draftParts.length) return false;
  const excluded = new Set(membership.excluded);
  const added = new Set(membership.added.map(partKey));
  for (const { ref } of draftParts) {
    const key = partKey(ref);
    if (seen.has(key)) return false;
    if (belongsToOriginal(sourceNumber, ref) ? excluded.has(ref.index) : !added.has(key)) return false;
    seen.add(key);
  }
  return true;
}

/** The device overlay knows additions and exclusions. Source geometry stays in the worker. */
export function validDraftMembers(plates: readonly Plate[]) {
  const seen = new Set<string>();
  return plates.every((plate) => validDraftPlate(plate, seen));
}

export function draftPart(plate: Plate | undefined, ref: PartRef): DraftPart["values"] | undefined {
  if (!plate || !occurrence(ref) || !containsPart(plate, ref)) return;
  return { ...plate.draftParts?.find((entry) => samePart(entry.ref, ref))?.values };
}

/** Only unchanged source addresses have native IDs before an editable save rebinds the build. */
export function draftLocal(plate: Plate | undefined, plain: boolean): Overrides["local"] {
  const local: Record<string, DraftPart["values"]> = {};
  if (!plate) return local;
  for (const { ref, values } of plate.draftParts ?? []) {
    if (belongsToOriginal(plate.sourceNumber, ref)) local[processPart(ref, plain).id] = { ...values };
  }
  return local;
}

export function withDraftParts(plate: Plate, draftParts: readonly DraftPart[]): Plate {
  if (draftParts.length) return { ...plate, draftParts };
  const { draftParts: previous, ...base } = plate;
  return base;
}

export function sameDraftParts(a: Plate["draftParts"], b: Plate["draftParts"]) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  const previous = new Map(a.map(({ ref, values }) => [partKey(ref), values]));
  return b.every(({ ref, values }) => sameValues(previous.get(partKey(ref)), values));
}

/** Write each exception directly on its new build item. Never silently drop an unbound or duplicate address. */
export function savedDraftParts(parts: Plate["draftParts"] = []) {
  const pending = new Map<string, DraftPart["values"]>();
  for (const entry of parts) {
    if (isDraftPart(entry)) pending.set(partKey(entry.ref), entry.values);
  }
  const valid = pending.size === parts.length;
  return {
    take(key: string) {
      const draftProcess = pending.get(key);
      pending.delete(key);
      return draftProcess ? { draftProcess } : {};
    },
    complete: () => valid && !pending.size,
  };
}
