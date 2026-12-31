import type { EditorPlateId } from "../../open/editor-document";
import type { ModelPlates } from "../../open/model-plates";
import type { PartRef } from "../../open/part-membership";
import { partKey } from "../../open/part-placements";
import type { RowMenu } from "./row-menu";

export function partLockActions(menus: RowMenu, model: ModelPlates, plate: EditorPlateId, parts: readonly PartRef[]) {
  const locked = new Set(model.lockedParts(plate).map(partKey));
  const states = parts.map((part) => locked.has(partKey(part)));
  return [
    states.includes(false) && menus.item("Lock", () => model.setPartLock(plate, parts, true)),
    states.includes(true) && menus.item("Unlock", () => model.setPartLock(plate, parts, false)),
  ].filter(Boolean);
}
