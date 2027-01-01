import { parseToolpath } from "../../../toolpath/parse";

export type WallCounts = number | readonly [number, number];

// Independently known centrelines for a 10 × 8 mm box at (33, 27).
const rectangles = [
  [33.2, 27.2, 42.8, 34.8],
  [33.6, 27.6, 42.4, 34.4],
  [34, 28, 42, 34],
  [34.4, 28.4, 41.6, 33.6],
  [34.8, 28.8, 41.2, 33.2],
] as const;

// Compare both ends of every deposited segment. Travels, repeated outlines,
// missing closures and comments announcing a wall cannot pass as extra paths.
export function deposits(bytes: Uint8Array) {
  const parsed = parseToolpath(bytes);
  if (parsed.status !== "toolpath") throw new Error(parsed.status);
  const { heights, lines } = parsed.path;
  return { heights, lines: lines.map(({ purpose, points, ends }) => ({ purpose, points, ends })) };
}

export function expectedDeposits(counts: WallCounts) {
  const boxes = typeof counts === "number" ? [counts] : counts;
  function paths(purpose: "outer" | "inner", segments: number) {
    const points = boxes.flatMap((count, index) => {
      const walls = purpose === "outer" ? rectangles.slice(0, 1) : rectangles.slice(1, count);
      // The second occurrence starts at (53, 47), twenty mm away on each axis.
      const offset = index * 20;
      return walls.flatMap(([left, bottom, right, top]) => {
        const a = [left + offset, bottom + offset, 0.2];
        const b = [right + offset, bottom + offset, 0.2];
        const c = [right + offset, top + offset, 0.2];
        const d = [left + offset, top + offset, 0.2];
        return [...a, ...b, ...b, ...c, ...c, ...d, ...d, ...a];
      });
    });
    return { purpose, points: new Float32Array(points), ends: new Uint32Array([segments]) };
  }
  const inner = boxes.reduce((total, count) => total + count - 1, 0);
  return { heights: new Float64Array([0.2]), lines: [paths("outer", 4 * boxes.length), paths("inner", 4 * inner)] };
}
