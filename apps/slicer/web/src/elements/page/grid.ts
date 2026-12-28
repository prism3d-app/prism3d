import { type Bounds, bodyId, type ViewBody } from "@prism3d/shared/viewport";
import type { Bed } from "../../import/settings";

/** An even-odd fill along one coordinate clips grid strokes to the actual outline, including notches. */
function crossings(bed: Bed, axis: 0 | 1, at: number) {
  const across = axis === 0 ? 1 : 0;
  const xs: number[] = [];
  let a = bed.at(-1);
  for (const b of bed) {
    if (a && a[axis] > at !== b[axis] > at) {
      const fraction = (at - a[axis]) / (b[axis] - a[axis]);
      xs.push(a[across] + fraction * (b[across] - a[across]));
    }
    a = b;
  }
  return xs.sort((left, right) => left - right);
}

function parallel(bed: Bed, axis: 0 | 1, start: number, end: number, step: number) {
  const points: number[] = [];
  const pair = axis === 0 ? (a: number, b: number) => [a, b] : (a: number, b: number) => [b, a];
  for (let at = Math.ceil(start / step) * step; at < end; at += step) {
    const stops = crossings(bed, axis, at);
    for (let i = 0; i + 1 < stops.length; i += 2) {
      points.push(...pair(at, stops[i] ?? 0), 0, ...pair(at, stops[i + 1] ?? 0), 0);
    }
  }
  return points;
}

function strokes(bed: Bed, [low, high]: Bounds) {
  const step = Math.max(10, Math.ceil(Math.max(high[0] - low[0], high[1] - low[1]) / 400) * 10);
  return [...parallel(bed, 0, low[0], high[0], step), ...parallel(bed, 1, low[1], high[1], step)];
}

function outline(bed: Bed) {
  const points: number[] = [];
  let a = bed.at(-1);
  for (const b of bed) {
    if (a) points.push(...a, 0, ...b, 0);
    a = b;
  }
  return points;
}

export function plateLines(bed: Bed, area: Bounds): readonly ViewBody[] {
  const lines = strokes(bed, area);
  const edges: ViewBody = {
    id: bodyId("area:outline"),
    geometry: { points: new Float32Array(outline(bed)), lines: true },
    color: [0.38, 0.49, 0.58],
  };
  return lines.length
    ? [
        edges,
        {
          id: bodyId("area:grid"),
          geometry: { points: new Float32Array(lines), lines: true },
          color: [0.24, 0.32, 0.39],
        },
      ]
    : [edges];
}
