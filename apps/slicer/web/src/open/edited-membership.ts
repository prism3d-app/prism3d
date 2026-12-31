import type { EditorPlateId } from "./editor-document";
import { type PartMembership, type PartRef, placePart, positioned, takePart, transferPart } from "./part-membership";
import type { PartPlacement } from "./part-placements";

/** Part refs must be resolved by the open model before making these changes. */
export type PartMoveOrRemoval =
  | { readonly type: "remove-part"; readonly from: EditorPlateId; readonly part: PartRef }
  | { readonly type: "move-part"; readonly from: EditorPlateId; readonly to: EditorPlateId; readonly part: PartRef };

export type PartEdit =
  | { readonly type: "add-parts"; readonly to: EditorPlateId; readonly parts: readonly PartRef[] }
  | { readonly type: "position-parts"; readonly from: EditorPlateId; readonly placements: readonly PartPlacement[] }
  | PartMoveOrRemoval;

interface Plate {
  readonly id: EditorPlateId;
  readonly sourceNumber: number | null;
  readonly membership: PartMembership;
}

function append(plate: Plate | undefined, parts: readonly PartRef[]) {
  if (!plate || !parts.length) return;
  let membership = plate.membership;
  for (const part of parts) {
    const next = placePart(membership, plate.sourceNumber, part);
    if (!next) return;
    membership = next;
  }
  return new Map([[plate.id, membership]]);
}

function mapMembership(plate: Plate, membership: PartMembership | undefined) {
  return membership && new Map([[plate.id, membership]]);
}

function relocate(from: Plate, to: Plate | undefined, part: PartRef) {
  if (!to || to === from) return;
  const moved = transferPart(from, to, part);
  return (
    moved &&
    new Map([
      [from.id, moved.remaining],
      [to.id, moved.placed],
    ])
  );
}

export function editedMembership(plates: readonly Plate[], edit: PartEdit) {
  const find = (key: EditorPlateId) => plates.find(({ id }) => id === key);
  if (edit.type === "add-parts") return append(find(edit.to), edit.parts);
  const from = find(edit.from);
  if (!from) return;
  if (edit.type === "position-parts") return mapMembership(from, positioned(from, edit.placements));
  if (edit.type === "remove-part") return mapMembership(from, takePart(from.membership, from.sourceNumber, edit.part));
  return relocate(from, find(edit.to), edit.part);
}
