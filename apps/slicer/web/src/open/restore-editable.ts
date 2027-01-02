import type { RestoredManifest } from "../import/editable-manifest";
import type { DocumentSnapshot } from "./editor-document";
import { emptyMembership } from "./part-membership";

export function restoredDocument(manifest: RestoredManifest): DocumentSnapshot {
  const { plates, nextPlate, nextCopy, physicalTarget, globalProcess, draftProcess } = manifest;
  return {
    nextPlate,
    nextCopy,
    ...(physicalTarget && { physicalTarget }),
    ...(manifest.printSetup && { printSetup: manifest.printSetup }),
    ...(globalProcess && { globalProcess }),
    ...(draftProcess && { draftProcess }),
    plates: plates.map(({ parts, ...plate }, index) => {
      const sourceNumber = index + 1;
      return {
        ...plate,
        sourceNumber,
        membership: emptyMembership,
        lockedParts: parts
          .filter(({ locked }) => locked)
          .map(({ item }) => ({ source: 0, plate: sourceNumber, index: item })),
      };
    }),
  };
}
