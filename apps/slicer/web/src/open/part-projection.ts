import { isRecord } from "@prism3d/shared/cad/shape";
import type { PartMembership, PartRef } from "./part-membership";
import { type Occurrence, type PartSource, plateOrigin } from "./source-parts";

// The file readers bound occurrence counts; leave room for both the primary and staged sources.
const MAX_MEMBERSHIP_ENTRIES = 40_000;
export type ResolvePart = (ref: PartRef) => Occurrence | undefined;

const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

function partRef(value: unknown): value is PartRef {
  if (!isRecord(value)) return false;
  const { source, plate, index } = value;
  return integer(source) && source >= 0 && integer(plate) && plate > 0 && integer(index) && index >= 0;
}

function membershipShape(value: unknown): value is PartMembership {
  if (!isRecord(value)) return false;
  const { excluded, added } = value;
  if (!Array.isArray(excluded) || !Array.isArray(added) || excluded.length + added.length > MAX_MEMBERSHIP_ENTRIES) {
    return false;
  }
  for (const index of excluded) {
    if (!integer(index) || index < 0) return false;
  }
  for (const ref of added) {
    if (!partRef(ref)) return false;
  }
  return true;
}

function* ordered(
  originals: Iterable<Occurrence>,
  excluded: ReadonlySet<number>,
  added: readonly PartRef[],
  resolve: ResolvePart,
) {
  for (const part of originals) {
    if (!excluded.has(part.ref.index)) yield part;
  }
  for (const ref of added) {
    const part = resolve(ref);
    if (part) yield part;
  }
}

/** Reject the entire projection if a source, destination, or occurrence cannot be verified. */
export function projectParts(primary: PartSource, plate: number | null, membership: unknown, resolve: ResolvePart) {
  if (!membershipShape(membership)) return;
  const { excluded, added } = membership;
  if (!excluded.length && !added.length) return primary.on(plate);
  if (!plateOrigin(primary.model, plate)) return;

  const removed = new Set<number>();
  for (const index of excluded) {
    if (plate === null || removed.has(index) || !primary.resolve({ source: 0, plate, index })) return;
    removed.add(index);
  }
  const seen = new Set<string>();
  for (const ref of added) {
    if (ref.source === 0 && ref.plate === plate) return;
    const key = `${ref.source}:${ref.plate}:${ref.index}`;
    if (seen.has(key) || !resolve(ref)?.origin) return;
    seen.add(key);
  }
  return ordered(primary.on(plate), removed, added, resolve);
}
