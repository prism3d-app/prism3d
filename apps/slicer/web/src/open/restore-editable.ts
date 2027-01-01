import type { RestoredManifest } from "../import/editable-manifest";
import type { DocumentSnapshot } from "./editor-document";
import { emptyMembership } from "./part-membership";

export function restoredDocument(manifest: RestoredManifest): DocumentSnapshot {
  const { plates, nextPlate, nextCopy, physicalTarget, globalProcess } = manifest;
  return {
    nextPlate,
    nextCopy,
    ...(physicalTarget && { physicalTarget }),
    ...(globalProcess && { globalProcess }),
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
