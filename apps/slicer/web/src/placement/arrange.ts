import type { Bounds } from "@prism3d/shared/viewport";
import type { PointMm, PrintVolume } from "../physical-target/catalog";
import { EDGE_MM, footprint } from "../physical-target/footprint";

/** XY spacing between printable bounds, independent of nozzle and engine. */
export const ARRANGE_GAP_MM = 2;
const MAX_TRIES = 32_768;
const MAX_PLATE_PARTS = 256;

export interface ArrangePart {
  readonly bounds: Bounds;
  readonly movable: boolean;
}

export type Rectangle = {
  readonly left: number;
  readonly front: number;
  readonly right: number;
  readonly back: number;
};
type Position = { readonly part: number; readonly at: PointMm };
type Budget = { remaining: number };

export function projected([[left, front], [right, back]]: Bounds): Rectangle {
  return { left, front, right, back };
}

export function fitsHeight([low, high]: Bounds, volume: PrintVolume) {
  return low[2] >= -EDGE_MM && high[2] <= volume.heightMm + EDGE_MM;
}

function separated(a: Rectangle, b: Rectangle) {
  return (
    a.right + ARRANGE_GAP_MM <= b.left ||
    b.right + ARRANGE_GAP_MM <= a.left ||
    a.back + ARRANGE_GAP_MM <= b.front ||
    b.back + ARRANGE_GAP_MM <= a.front
  );
}

function withinOutline({ left, front, right, back }: Rectangle, contains: ReturnType<typeof footprint>) {
  const a: PointMm = [left, front];
  const b: PointMm = [right, front];
  const c: PointMm = [right, back];
  const d: PointMm = [left, back];
  return contains(a, b, c) && contains(a, c, d);
}

function anchors(boundary: readonly number[], obstacles: readonly (readonly [number, number])[], size: number) {
  const first = Math.min(...boundary);
  const last = Math.max(...boundary) - size;
  const positions = new Set([first, last]);
  for (const edge of boundary) {
    positions.add(edge);
    positions.add(edge - size);
  }
  for (const [low, high] of obstacles) {
    positions.add(low - size - ARRANGE_GAP_MM);
    positions.add(high + ARRANGE_GAP_MM);
  }
  return Array.from(positions)
    .filter((p) => p >= first && p <= last)
    .sort((a, b) => a - b);
}

function layout(volume: PrintVolume) {
  const outline = [...volume.outlineMm, ...volume.keepOutsMm.flat()];
  const x = outline.map(([x]) => x);
  const y = outline.map(([, y]) => y);
  return { x, y, contains: footprint(volume.outlineMm, volume.keepOutsMm) };
}

function position(
  bed: ReturnType<typeof layout>,
  rect: Rectangle,
  obstacles: readonly Rectangle[],
  budget: Budget,
): Rectangle | undefined {
  const width = rect.right - rect.left;
  const depth = rect.back - rect.front;
  const xs = anchors(
    bed.x,
    obstacles.map(({ left, right }) => [left, right]),
    width,
  );
  const ys = anchors(
    bed.y,
    obstacles.map(({ front, back }) => [front, back]),
    depth,
  );
  for (const front of ys) {
    for (const left of xs) {
      if (budget.remaining <= 0) return;
      budget.remaining--;
      const next = { left, front, right: left + width, back: front + depth };
      if (obstacles.every((other) => separated(other, next)) && withinOutline(next, bed.contains)) return next;
    }
  }
  // On an irregular bed the current position may be valid but not on a candidate anchor.
  return obstacles.every((other) => separated(other, rect)) && withinOutline(rect, bed.contains) ? rect : undefined;
}

function area({ left, right, front, back }: Rectangle) {
  return (right - left) * (back - front);
}

/** Arrange, overflow, and Fill use the same anchors, clearance, footprint, and candidate budget. */
export function referencePacking(volume: PrintVolume) {
  const bed = layout(volume);
  const budget = { remaining: MAX_TRIES };
  return {
    exhausted: () => budget.remaining <= 0,
    place: (rect: Rectangle, occupied: readonly Rectangle[]) => position(bed, rect, occupied, budget),
  };
}

function pack(
  candidates: readonly number[],
  parts: readonly ArrangePart[],
  occupied: Map<number, Rectangle>,
  volume: PrintVolume,
  packing: ReturnType<typeof referencePacking>,
  incoming: boolean,
) {
  const placed: Position[] = [];
  const unplaced: number[] = [];
  for (const index of candidates) {
    const part = parts[index];
    if (!part) continue;
    const original = projected(part.bounds);
    if (!fitsHeight(part.bounds, volume)) {
      unplaced.push(index);
      continue;
    }
    occupied.delete(index);
    const next = packing.place(original, Array.from(occupied.values()));
    if (next || !incoming) occupied.set(index, next ?? original);
    if (next) placed.push({ part: index, at: [next.left - original.left, next.front - original.front] });
    else unplaced.push(index);
  }
  return { placed, unplaced };
}

function reservations(parts: readonly ArrangePart[], incoming: boolean) {
  // A cross-plate proposal has not landed yet, so its parts don't reserve their source positions.
  return new Map(
    parts.flatMap(({ bounds, movable }, index) => (incoming && movable ? [] : [[index, projected(bounds)] as const])),
  );
}

function canRetry({ placed, unplaced }: ReturnType<typeof pack>) {
  return unplaced.length > 0 && placed.some(({ at }) => at[0] !== 0 || at[1] !== 0);
}

/** Pack conservative XY bounds without rotating or lifting parts. Until a part is
 * placed, its original footprint stays reserved, so an unplaced part can stay put. */
export function arrangeBounds(parts: readonly ArrangePart[], volume: PrintVolume, incoming = false) {
  if (parts.length > MAX_PLATE_PARTS) return;
  const occupied = reservations(parts, incoming);
  const candidates = parts.flatMap(({ movable, bounds }, index) =>
    movable ? [{ index, area: area(projected(bounds)) }] : [],
  );
  candidates.sort((a, b) => b.area - a.area || a.index - b.index);
  const packing = referencePacking(volume);
  const first = pack(
    candidates.map(({ index }) => index),
    parts,
    occupied,
    volume,
    packing,
    incoming,
  );
  // A later move can free an earlier part's destination; retry that subset once.
  if (incoming || packing.exhausted() || !canRetry(first)) return first;
  const second = pack(first.unplaced, parts, occupied, volume, packing, incoming);
  return { placed: [...first.placed, ...second.placed], unplaced: second.unplaced };
}
