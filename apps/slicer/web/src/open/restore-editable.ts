import type { RestoredManifest } from "../import/editable-manifest";
import type { DocumentSnapshot } from "./editor-document";
import { emptyMembership } from "./part-membership";

export function restoredDocument({ plates, nextPlate, nextCopy, physicalTarget }: RestoredManifest): DocumentSnapshot {
  return {
    nextPlate,
    nextCopy,
    ...(physicalTarget && { physicalTarget }),
    plates: plates.map(({ id, name, locked, parts, plan }, index) => {
      const sourceNumber = index + 1;
      return {
        id,
        name,
        locked,
        sourceNumber,
        plan,
        membership: emptyMembership,
        lockedParts: parts
          .filter(({ locked }) => locked)
          .map(({ item }) => ({ source: 0, plate: sourceNumber, index: item })),
      };
    }),
  };
}
