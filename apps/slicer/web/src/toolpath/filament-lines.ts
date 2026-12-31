import { type DrawLines, FILAMENT_IDS, type FilamentId } from "./format";

const segmentSize = 6;

function splitLine(line: DrawLines, ids: Uint8Array, filament: FilamentId, count: number): DrawLines {
  if (line.ordinals.length === count) return { ...line, filament };
  const points = new Float32Array(count * segmentSize);
  const ordinals = new Uint32Array(count);
  const ends = new Uint32Array(line.ends.length);
  let write = 0;
  let read = 0;
  for (const [layer, end] of line.ends.entries()) {
    for (; read < end; read++) {
      const ordinal = line.ordinals[read] ?? 0;
      if (ids[ordinal - 1] !== filament) continue;
      for (let axis = 0; axis < segmentSize; axis++) {
        points[write * segmentSize + axis] = line.points[read * segmentSize + axis] ?? 0;
      }
      ordinals[write++] = ordinal;
    }
    ends[layer] = write;
  }
  return { purpose: line.purpose, filament, points, ordinals, ends };
}

/** Partition once in the worker. The viewport gets just one copy, shared by both color modes. */
export function filamentLines(lines: readonly DrawLines[], ids: Uint8Array) {
  return lines.flatMap((line) => {
    let first = 0;
    for (const ordinal of line.ordinals) if (ids[ordinal - 1] === 0) first++;
    const counts = [first, line.ordinals.length - first];
    return FILAMENT_IDS.flatMap((id) => {
      const count = counts[id] ?? 0;
      return count ? [splitLine(line, ids, id, count)] : [];
    });
  });
}
