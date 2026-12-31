/** An occurrence in one source model, not a mesh or a row position. */
export interface PartRef {
  readonly source: number;
  readonly plate: number;
  readonly index: number;
}

/** Imported membership stays in the worker. Only the edits travel with the document. */
export interface PartMembership {
  readonly excluded: readonly number[];
  readonly added: readonly PartRef[];
}

export const emptyMembership: PartMembership = { excluded: [], added: [] };

export function changedMembership({ excluded, added }: PartMembership) {
  return excluded.length > 0 || added.length > 0;
}

interface PartPlate {
  readonly sourceNumber: number | null;
  readonly membership: PartMembership;
}

function samePart(a: PartRef, b: PartRef) {
  return a.source === b.source && a.plate === b.plate && a.index === b.index;
}

function belongsToOriginal(sourcePlate: number | null, part: PartRef) {
  return part.source === 0 && part.plate === sourcePlate;
}

/** The caller resolves the occurrence against its worker source before applying an edit. */
export function takePart(plate: PartMembership, sourcePlate: number | null, part: PartRef): PartMembership | undefined {
  const matching = plate.added.findIndex((entry) => samePart(entry, part));
  if (matching >= 0) return { ...plate, added: plate.added.toSpliced(matching, 1) };
  if (!belongsToOriginal(sourcePlate, part) || plate.excluded.includes(part.index)) return;
  return { ...plate, excluded: [...plate.excluded, part.index] };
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
  return placed ? { remaining, placed } : undefined;
}
