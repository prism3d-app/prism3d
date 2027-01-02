import { readShape } from "@prism3d/shared/cad/shape";
import type { Plate } from "./editor-document";
import { occurrence, plain } from "./occurrence-records";
import { containsPart, type PartRef } from "./part-membership";
import { partIndex, partKey, samePart } from "./part-placements";

export interface PartFilament {
  readonly ref: PartRef;
  readonly slot: number;
}

// Slots are document addresses, independent of the active profile or number of tools.
export function isFilamentSlot(value: unknown): value is number {
  return partIndex(value) && value < 256;
}

export function isPartFilament(value: unknown): value is PartFilament {
  return plain(value) && readShape(value, { ref: occurrence, slot: isFilamentSlot }).ok;
}

// Review reads every part on the plate, including off-screen rows. Each edit creates a new array.
const indices = new WeakMap<readonly PartFilament[], ReadonlyMap<string, number>>();

export function assignedSlot(plate: Plate | undefined, ref: PartRef): number | undefined {
  if (!plate?.filaments || !occurrence(ref) || !containsPart(plate, ref)) return;
  let index = indices.get(plate.filaments);
  if (!index) {
    index = new Map(plate.filaments.map((entry) => [partKey(entry.ref), entry.slot]));
    indices.set(plate.filaments, index);
  }
  const slot = index.get(partKey(ref));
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
