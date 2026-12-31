import type { EditorPlateId, Plate } from "./editor-document";
import { emptyMembership } from "./part-membership";

export function newPlate(id: EditorPlateId, name: string | null = null): Plate {
  return { id, sourceNumber: null, name, locked: false, lockedParts: [], plan: null, membership: emptyMembership };
}

export function plateViews(
  plates: readonly Plate[],
  imported: readonly { readonly number: number; readonly items: number }[],
) {
  const counts = new Map(imported.map(({ number, items }) => [number, items]));
  return plates.map(({ id, name, locked, sourceNumber, membership }, index) => ({
    id,
    name,
    locked,
    number: index + 1,
    sourceNumber,
    items:
      (sourceNumber === null ? 0 : (counts.get(sourceNumber) ?? 0)) -
      membership.excluded.length +
      membership.added.length,
  }));
}
