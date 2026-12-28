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

function strokes(bed: Bed, [low, high]: Bounds) {
  const points: number[] = [];
  const step = Math.max(10, Math.ceil(Math.max(high[0] - low[0], high[1] - low[1]) / 400) * 10);
  for (const axis of [0, 1] as const) {
    for (let at = Math.ceil(low[axis] / step) * step; at < high[axis]; at += step) {
      const stops = crossings(bed, axis, at);
      for (let i = 0; i + 1 < stops.length; i += 2) {
        const a = stops[i] ?? 0;
        const b = stops[i + 1] ?? 0;
        if (axis === 0) points.push(at, a, 0, at, b, 0);
        else points.push(a, at, 0, b, at, 0);
      }
    }
  }
  return points;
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
