import { isList, isRecord } from "@prism3d/shared/cad/shape";
import type { PartMembership, PartRef } from "./part-membership";
import { type Occurrence, type PartSource, plateOrigin } from "./source-parts";

// The file readers bound occurrence counts; leave room for both the primary and staged sources.
const MAX_MEMBERSHIP_ENTRIES = 40_000;
type ResolvePart = (ref: PartRef) => Occurrence | undefined;

const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
const partIndex = (value: unknown) => integer(value) && value >= 0;

function partRef(value: unknown): value is PartRef {
  if (!isRecord(value)) return false;
  const { source, plate, index } = value;
  return partIndex(source) && integer(plate) && plate > 0 && partIndex(index);
}

function everyEntry(values: readonly unknown[], valid: (entry: unknown) => boolean) {
  // Array.every would skip holes in a malformed wire array.
  for (const entry of values) {
    if (!valid(entry)) return false;
  }
  return true;
}

function membershipShape(value: unknown): value is PartMembership {
  if (!isRecord(value)) return false;
  const { excluded, added } = value;
  return (
    isList(excluded) &&
    isList(added) &&
    excluded.length + added.length <= MAX_MEMBERSHIP_ENTRIES &&
    everyEntry(excluded, partIndex) &&
    everyEntry(added, partRef)
  );
}

function exclusions(primary: PartSource, plate: number | null, indices: readonly number[]) {
  const removed = new Set(indices);
  if (removed.size !== indices.length) return;
  for (const index of removed) {
    if (plate === null || !primary.resolve({ source: 0, plate, index })) return;
  }
  return removed;
}

function additions(plate: number | null, refs: readonly PartRef[], resolve: ResolvePart) {
  const placed = new Map<string, Occurrence>();
  for (const ref of refs) {
    if (ref.source === 0 && ref.plate === plate) return;
    const part = resolve(ref);
    if (!part?.origin) return;
    const key = `${ref.source}:${ref.plate}:${ref.index}`;
    if (placed.has(key)) return;
    placed.set(key, part);
  }
  return placed.values();
}

function* ordered(originals: Iterable<Occurrence>, excluded: ReadonlySet<number>, added: Iterable<Occurrence>) {
  for (const part of originals) {
    if (!excluded.has(part.ref.index)) yield part;
  }
  yield* added;
}

/** Reject the entire projection if a source, destination, or occurrence cannot be verified. */
export function projectParts(primary: PartSource, plate: number | null, membership: unknown, resolve: ResolvePart) {
  if (!membershipShape(membership)) return;
  const { excluded, added } = membership;
  if (!excluded.length && !added.length) return primary.on(plate);
  if (!plateOrigin(primary.model, plate)) return;
  const removed = exclusions(primary, plate, excluded);
  if (!removed) return;
  const placed = additions(plate, added, resolve);
  return placed ? ordered(primary.on(plate), removed, placed) : undefined;
}
