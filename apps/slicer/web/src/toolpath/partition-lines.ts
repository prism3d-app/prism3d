import type { DrawLines } from "./format";

const segmentSize = 6;
type Attribution = Pick<DrawLines, "filament" | "speedSlot">;

function splitLine(line: DrawLines, ids: Uint8Array, group: number, count: number) {
  const points = new Float32Array(count * segmentSize);
  const ordinals = new Uint32Array(count);
  const ends = new Uint32Array(line.ends.length);
  let write = 0;
  let read = 0;
  for (const [layer, end] of line.ends.entries()) {
    for (; read < end; read++) {
      const ordinal = line.ordinals[read] ?? 0;
      if (ids[ordinal - 1] !== group) continue;
      for (let axis = 0; axis < segmentSize; axis++) {
        points[write * segmentSize + axis] = line.points[read * segmentSize + axis] ?? 0;
      }
      ordinals[write++] = ordinal;
    }
    ends[layer] = write;
  }
  return { points, ordinals, ends };
}

/** Keep all bins together in one draw packet, retaining move order in each batch. */
export function partitionLines(lines: readonly DrawLines[], ids: Uint8Array, groups: readonly Attribution[]) {
  return lines.flatMap((line): DrawLines[] => {
    const counts = new Uint32Array(groups.length);
    for (const ordinal of line.ordinals) {
      const group = ids[ordinal - 1] ?? 0;
      counts[group] = (counts[group] ?? 0) + 1;
    }
    return groups.flatMap((attribution, group) => {
      const count = counts[group] ?? 0;
      if (!count) return [];
      const geometry = line.ordinals.length === count ? line : splitLine(line, ids, group, count);
      return [{ ...line, ...geometry, ...attribution }];
    });
  });
}
