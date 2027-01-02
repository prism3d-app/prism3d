import { isRecord } from "@prism3d/shared/cad/shape";
import type { Plate } from "./editor-document";
import { belongsToOriginal, type PartRef } from "./part-membership";
import { isPartRef, partKey } from "./part-placements";

// Structured clone drops extra properties on Maps and other built-in objects.
export function plain(value: unknown) {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function occurrence(value: unknown): value is PartRef {
  if (!isPartRef(value) || !plain(value)) return false;
  const keys = Object.keys(value);
  const fields = value.copy === undefined ? ["source", "plate", "index"] : ["source", "plate", "index", "copy"];
  return keys.length === fields.length && fields.every((field) => keys.includes(field));
}

function validOnPlate(plate: Plate, field: "draftParts" | "filaments", seen: Set<string>) {
  const entries = plate[field];
  if (!entries) return true;
  if (!entries.length) return false;
  const excluded = new Set(plate.membership.excluded);
  const added = new Set(plate.membership.added.map(partKey));
  for (const { ref } of entries) {
    const key = partKey(ref);
    if (seen.has(key)) return false;
    if (belongsToOriginal(plate.sourceNumber, ref) ? excluded.has(ref.index) : !added.has(key)) return false;
    seen.add(key);
  }
  return true;
}

/** Each occurrence may have one record of each kind, on exactly the plate that contains it. */
export function validDraftMembers(plates: readonly Plate[]) {
  const settings = new Set<string>();
  const filaments = new Set<string>();
  return plates.every(
    (plate) => validOnPlate(plate, "draftParts", settings) && validOnPlate(plate, "filaments", filaments),
  );
}
