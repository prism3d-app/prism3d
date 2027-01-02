import { isRecord, readShape } from "@prism3d/shared/cad/shape";
import type { Plate } from "./editor-document";
import { belongsToOriginal, containsPart, type PartRef } from "./part-membership";
import { isPartRef, partIndex, partKey, samePart } from "./part-placements";

export interface PartFilament {
  readonly ref: PartRef;
  readonly slot: number;
}

// Slots are document addresses, independent of the active profile or number of tools.
export function isFilamentSlot(value: unknown): value is number {
  return partIndex(value) && value < 256;
}

function plain(value: unknown) {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function occurrence(value: unknown): value is PartRef {
  if (!isPartRef(value) || !plain(value)) return false;
  const fields = value.copy === undefined ? ["source", "plate", "index"] : ["source", "plate", "index", "copy"];
  const keys = Object.keys(value);
  return fields.length === keys.length && fields.every((field) => keys.includes(field));
}

export function isPartFilament(value: unknown): value is PartFilament {
  return plain(value) && readShape(value, { ref: occurrence, slot: isFilamentSlot }).ok;
}

export function assignedSlot(plate: Plate | undefined, ref: PartRef): number | undefined {
  if (!plate || !occurrence(ref) || !containsPart(plate, ref)) return;
  const slot = plate.filaments?.find((entry) => samePart(entry.ref, ref))?.slot;
  return isFilamentSlot(slot) ? slot : undefined;
}

export function withFilament(plate: Plate, ref: PartRef, slot: number): Plate | undefined {
  if (!isFilamentSlot(slot) || !occurrence(ref) || !containsPart(plate, ref)) return;
  const current = plate.filaments ?? [];
  const index = current.findIndex((entry) => samePart(entry.ref, ref));
  if (current[index]?.slot === slot) return;
  const entry = { ref: { ...ref }, slot };
  return { ...plate, filaments: index < 0 ? [...current, entry] : current.with(index, entry) };
}

export function sameFilaments(a: Plate["filaments"], b: Plate["filaments"]) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  const slots = new Map(a.map(({ ref, slot }) => [partKey(ref), slot]));
  return b.every(({ ref, slot }) => slots.get(partKey(ref)) === slot);
}

/** Original geometry stays in the worker; the device overlay can verify edits and unique ownership. */
export function validFilamentMembers(plates: readonly Plate[]) {
  const seen = new Set<string>();
  return plates.every(({ filaments, sourceNumber, membership }) => {
    if (!filaments) return true;
    if (!filaments.length) return false;
    const excluded = new Set(membership.excluded);
    const added = new Set(membership.added.map(partKey));
    return filaments.every(({ ref }) => {
      const key = partKey(ref);
      if (seen.has(key)) return false;
      seen.add(key);
      return belongsToOriginal(sourceNumber, ref) ? !excluded.has(ref.index) : added.has(key);
    });
  });
}
