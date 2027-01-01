import { type Bounds, bodyId, type Vector, type ViewBody } from "@prism3d/shared/viewport";
import type { PointMm, PrintVolume } from "../physical-target/catalog";
import { plateLines } from "./plate-grid";

export type BedFinish = "smooth" | "textured" | "satin" | null;

type Edge = readonly [PointMm, PointMm];

// Mesh colors are in the viewport's RGB space, not the UI palette.
const finishColor: Record<Exclude<BedFinish, null>, Vector> = {
  smooth: [0.54, 0.36, 0.11],
  textured: [0.38, 0.28, 0.15],
  satin: [0.28, 0.31, 0.32],
};
const neutral: Vector = [0.15, 0.21, 0.27];
const tableZ = -0.02;
const axisLength = 18;

export function bedBounds(outline: readonly PointMm[]): Bounds {
  const x = outline.map(([x]) => x);
  const y = outline.map(([, y]) => y);
  return [
    [Math.min(...x), Math.min(...y), 0],
    [Math.max(...x), Math.max(...y), 0],
  ];
}

function xAt([[x, y], [endX, endY]]: Edge, at: number) {
  return x + ((at - y) * (endX - x)) / (endY - y);
}

function edges(outline: readonly PointMm[]) {
  return outline.flatMap((point, index): Edge[] => {
    const previous = outline.at(index - 1);
    return previous && previous[1] !== point[1] ? [[previous, point]] : [];
  });
}

function active(edges: readonly Edge[], y: number) {
  return edges.filter(([a, b]) => a[1] > y !== b[1] > y).sort((a, b) => xAt(a, y) - xAt(b, y));
}

/** Fill each band between vertices by pairing its edges with the even-odd rule. */
function surfaceMesh(outline: readonly PointMm[]) {
  const stops = [...new Set(outline.map(([, y]) => y))].sort((a, b) => a - b);
  const border = edges(outline);
  const points: number[] = [];
  for (const [index, bottom] of stops.entries()) {
    const top = stops[index + 1];
    if (top === undefined) break;
    const sides = active(border, (bottom + top) / 2);
    for (let i = 0; i < sides.length; i += 2) {
      const left = sides[i];
      const right = sides[i + 1];
      if (!left || !right) break;
      const a = xAt(left, bottom);
      const b = xAt(right, bottom);
      const c = xAt(left, top);
      const d = xAt(right, top);
      if (a < b) points.push(a, bottom, tableZ, b, bottom, tableZ, d, top, tableZ);
      if (c < d) points.push(a, bottom, tableZ, d, top, tableZ, c, top, tableZ);
    }
  }
  return points;
}

function lines(id: string, color: Vector, points: readonly number[]): ViewBody {
  return { id: bodyId(`area:${id}`), color, geometry: { points: Float32Array.from(points), lines: true } };
}

function speckle(points: number[], a: number, b: number, y: number, stride: number) {
  const gap = Math.max(stride, (b - a) / 200);
  const phase = ((Math.floor(y / stride) % 3) * gap) / 3;
  for (let x = a + phase; x + 0.55 < b; x += gap) points.push(x, y, 0, x + 0.55, y, 0);
}

function pattern(outline: readonly PointMm[], bounds: Bounds, keepOut = false) {
  const border = edges(outline);
  const floor = bounds[0][1];
  const high = bounds[1][1];
  const stride = Math.max(keepOut ? 3 : 4, (high - floor) / 200);
  const points: number[] = [];
  for (let y = floor + stride / 2; y < high; y += stride) {
    const sides = active(border, y);
    for (let i = 0; i < sides.length; i += 2) {
      const left = sides[i];
      const right = sides[i + 1];
      if (!left || !right) break;
      const a = xAt(left, y);
      const b = xAt(right, y);
      if (keepOut) points.push(a, y, 0, b, y, 0);
      else speckle(points, a, b, y, stride);
    }
  }
  return points;
}

const origin = [
  lines("axis-x", [0.96, 0.39, 0.33], [0, 0, 0, axisLength, 0, 0]),
  lines("axis-y", [0.36, 0.84, 0.58], [0, 0, 0, 0, axisLength, 0]),
  lines("axis-z", [0.35, 0.7, 0.98], [0, 0, 0, 0, 0, axisLength]),
];
const reserved: Vector = [0.91, 0.38, 0.31];

function exclusion(outline: readonly PointMm[], index: number) {
  const bounds = bedBounds(outline);
  const [edge] = plateLines(outline, bounds);
  const strokes = [...(edge?.geometry.points ?? []), ...pattern(outline, bounds, true)];
  return lines(`keep-out:${index}`, reserved, strokes);
}

/** Only the published envelope defines these coordinates. Finish changes paint, not fit. */
export function physicalBedGeometry({ outlineMm, keepOutsMm }: PrintVolume, finish: BedFinish) {
  const bounds = bedBounds(outlineMm);
  const grid = plateLines(outlineMm, bounds);
  const fill = surfaceMesh(outlineMm);
  const dots = finish === "textured" ? pattern(outlineMm, bounds) : [];
  const surface: ViewBody[] = fill.length
    ? [
        {
          id: bodyId("area:surface"),
          color: finish ? finishColor[finish] : neutral,
          geometry: { points: new Float32Array(fill) },
        },
      ]
    : [];
  const texture = dots.length ? [lines("texture", [0.68, 0.54, 0.34], dots)] : [];
  const guides = [...grid, ...keepOutsMm.map(exclusion), ...origin];
  return { full: [...surface, ...guides, ...texture], guides };
}
