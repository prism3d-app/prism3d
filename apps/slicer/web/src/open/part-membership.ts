import { type PartPlacement, replacePlacements, samePart } from "./part-placements";

/** An occurrence backed by immutable source geometry, not a mesh or a row position. */
export interface PartRef {
  readonly source: number;
  readonly plate: number;
  readonly index: number;
  /** Document-issued occurrence number for a copy; absent on an original occurrence. */
  readonly copy?: number;
}

/** Imported membership stays in the worker. Only the edits travel with the document. */
export interface PartMembership {
  readonly excluded: readonly number[];
  readonly added: readonly PartRef[];
  readonly placements?: readonly PartPlacement[];
}

export const emptyMembership: PartMembership = { excluded: [], added: [] };

export function changedMembership({ excluded, added, placements }: PartMembership) {
  return excluded.length > 0 || added.length > 0 || !!placements?.length;
}

export function samePartRows(before: PartMembership | undefined, after: PartMembership | undefined) {
  return before?.excluded === after?.excluded && before?.added === after?.added;
}

interface PartPlate {
  readonly sourceNumber: number | null;
  readonly membership: PartMembership;
}

export function belongsToOriginal(sourcePlate: number | null, part: PartRef) {
  return part.copy === undefined && part.source === 0 && part.plate === sourcePlate;
}

export function containsPart({ sourceNumber, membership }: PartPlate, part: PartRef) {
  return (
    (belongsToOriginal(sourceNumber, part) && !membership.excluded.includes(part.index)) ||
    membership.added.some((entry) => samePart(entry, part))
  );
}

function withoutPartPlacement({ placements, ...membership }: PartMembership, part: PartRef): PartMembership {
  const remaining = placements?.filter((entry) => !samePart(entry.part, part));
  return remaining?.length ? { ...membership, placements: remaining } : membership;
}

export function positioned(plate: PartPlate, replacements: readonly PartPlacement[]): PartMembership | undefined {
  if (!replacements.every(({ part }) => containsPart(plate, part))) return;
  const { placements, ...membership } = plate.membership;
  const next = replacePlacements(placements, replacements);
  return next ? (next.length ? { ...membership, placements: next } : membership) : undefined;
}

/** The caller resolves the occurrence against its worker source before applying an edit. */
export function takePart(plate: PartMembership, sourcePlate: number | null, part: PartRef): PartMembership | undefined {
  const matching = plate.added.findIndex((entry) => samePart(entry, part));
  if (matching >= 0) return { ...withoutPartPlacement(plate, part), added: plate.added.toSpliced(matching, 1) };
  if (!belongsToOriginal(sourcePlate, part) || plate.excluded.includes(part.index)) return;
  return { ...withoutPartPlacement(plate, part), excluded: [...plate.excluded, part.index] };
}

export function placePart(
  plate: PartMembership,
  sourcePlate: number | null,
  part: PartRef,
): PartMembership | undefined {
  if (belongsToOriginal(sourcePlate, part)) {
    const matching = plate.excluded.indexOf(part.index);
    if (matching < 0) return;
    return { ...plate, excluded: plate.excluded.toSpliced(matching, 1) };
  }
  if (plate.added.some((entry) => samePart(entry, part))) return;
  return { ...plate, added: [...plate.added, { ...part }] };
}

/** Stage both sides before publishing either one as a document change. */
export function transferPart(from: PartPlate, to: PartPlate, part: PartRef) {
  const remaining = takePart(from.membership, from.sourceNumber, part);
  if (!remaining) return;
  const placed = placePart(to.membership, to.sourceNumber, part);
  if (!placed) return;
  const placement = from.membership.placements?.find((entry) => samePart(entry.part, part));
  return {
    remaining,
    placed: placement ? { ...placed, placements: [...(placed.placements ?? []), placement] } : placed,
  };
}
