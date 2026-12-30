import type { DrawLines } from "./format";

export function layerEnd(lines: readonly DrawLines[], layer: number) {
  return lines.reduce((count, line) => count + (line.ends[layer] ?? 0), 0);
}

/** Keep earlier layers and find this batch's last move at or before a file-order ordinal. */
export function prefixThrough(line: DrawLines, layer: number, ordinal: number) {
  return countThrough(line.ordinals, ordinal, line.ends[layer - 1] ?? 0, line.ends[layer] ?? 0);
}

export function countThrough(order: Uint32Array, ordinal: number, low = 0, high = order.length) {
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((order[middle] ?? Infinity) <= ordinal) low = middle + 1;
    else high = middle;
  }
  return low;
}

function validLayer(line: DrawLines, layer: number, before: number, after: number, seen: Uint8Array) {
  const first = line.ends[layer - 1] ?? 0;
  const end = line.ends[layer] ?? 0;
  let prior = before;
  for (let index = first; index < end; index++) {
    const ordinal = line.ordinals[index] ?? 0;
    if (ordinal <= prior || ordinal > after || seen[ordinal]) return false;
    seen[ordinal] = 1;
    prior = ordinal;
  }
  return true;
}

/** Each declared layer must contain a contiguous range of move numbers, with no gaps or duplicates. */
export function validMoveOrder(lines: readonly DrawLines[], layers: number, segments: number) {
  const seen = new Uint8Array(segments + 1);
  let before = 0;
  for (let layer = 0; layer < layers; layer++) {
    const end = layerEnd(lines, layer);
    if (end === before || !lines.every((line) => validLayer(line, layer, before, end, seen))) return false;
    before = end;
  }
  return true;
}
