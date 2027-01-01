import type { PointMm, PrintVolume } from "../physical-target/catalog";
import { type ArrangePart, fitsHeight, projected, referencePacking } from "./arrange";

type Copy = { readonly part: number; readonly deltaMm: PointMm };

/** Take turns among the selected source shapes. Every accepted copy becomes an
 * obstacle while the originals stay put. A bounded result isn't a maximum. */
export function fillBounds(parts: readonly ArrangePart[], volume: PrintVolume, max: number) {
  const occupied = parts.map(({ bounds }) => projected(bounds));
  const selected = parts.flatMap(({ movable, bounds }, part) =>
    movable && fitsHeight(bounds, volume) ? [{ part, rectangle: projected(bounds) }] : [],
  );
  const packing = referencePacking(volume);
  const copies: Copy[] = [];
  let active = selected;
  while (active.length) {
    const remaining = [];
    for (const source of active) {
      if (copies.length >= max || packing.exhausted()) return { copies, limited: true };
      const position = packing.place(source.rectangle, occupied);
      if (!position) continue;
      const deltaMm: PointMm = [position.left - source.rectangle.left, position.front - source.rectangle.front];
      occupied.push(position);
      copies.push({ part: source.part, deltaMm });
      remaining.push(source);
    }
    active = remaining;
  }
  return { copies, limited: packing.exhausted() };
}
