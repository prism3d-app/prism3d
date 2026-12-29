import type { Vector } from "@prism3d/shared/viewport";
import { dot, subtract } from "../../../../../shared/web/src/viewport/geometry";
import { cross } from "./mesh-triangles";

const MIN_RIM_VERTICES = 12;
const FULL_TURN_RADIANS = 2 * Math.PI;
// A larger unsampled sector could be an arc closed by a straight edge.
const MAX_GAP_RADIANS = (48 * Math.PI) / 180;
const MAX_RADIAL_ERROR_FRACTION = 0.005;
const MAX_RADIAL_ERROR_MM = 0.05;
// Allow Float32 mesh noise normal to the supplied plane, not a bent rim.
const MAX_PLANE_ERROR_MM = 0.0001;

type Point = readonly [x: number, y: number];
type PlaneBasis = readonly [across: Vector, up: Vector, normal: Vector];

interface Circle {
  readonly center: Point;
  readonly radius: number;
}

function unit([x, y, z]: Vector): Vector | null {
  const scale = Math.max(Math.abs(x), Math.abs(y), Math.abs(z));
  if (!(scale > 0 && Number.isFinite(scale))) return null;
  const length = Math.hypot(x / scale, y / scale, z / scale);
  return [x / scale / length, y / scale / length, z / scale / length];
}

function planeBasis(normal: Vector): PlaneBasis | null {
  const n = unit(normal);
  if (!n) return null;
  const axis: Vector = Math.abs(n[2]) < Math.SQRT1_2 ? [0, 0, 1] : [1, 0, 0];
  const across = unit(cross(axis, n));
  return across && [across, cross(n, across), n];
}

function projectLoop(loop: readonly Vector[], origin: Vector, [across, up, normal]: PlaneBasis) {
  const points: Point[] = [];
  let extent = 0;
  let minHeight = Infinity;
  let maxHeight = -Infinity;
  // Work in a local frame so a large world translation does not enter the fit.
  for (const vertex of loop) {
    const offset = subtract(vertex, origin);
    const x = dot(offset, across);
    const y = dot(offset, up);
    const height = dot(offset, normal);
    if (![x, y, height].every(Number.isFinite)) return null;
    points.push([x, y]);
    extent = Math.max(extent, Math.abs(x), Math.abs(y));
    minHeight = Math.min(minHeight, height);
    maxHeight = Math.max(maxHeight, height);
  }
  return extent > 0 ? { points, extent, planeError: (maxHeight - minHeight) / 2 } : null;
}

function fitCircle(points: readonly Point[]): Circle | null {
  let sumX = 0;
  let sumY = 0;
  for (const [x, y] of points) {
    sumX += x;
    sumY += y;
  }
  const meanX = sumX / points.length;
  const meanY = sumY / points.length;

  // Centered algebraic least squares: fit x² + y² = 2cx·x + 2cy·y + constant.
  // Centering decouples the constant; only a 2×2 system remains for the center.
  let xx = 0;
  let xy = 0;
  let yy = 0;
  let xSquaredDistance = 0;
  let ySquaredDistance = 0;
  for (const point of points) {
    const x = point[0] - meanX;
    const y = point[1] - meanY;
    const squaredDistance = x * x + y * y;
    xx += x * x;
    xy += x * y;
    yy += y * y;
    xSquaredDistance += x * squaredDistance;
    ySquaredDistance += y * squaredDistance;
  }
  const determinant = xx * yy - xy * xy;
  const variance = xx + yy;
  // Collinear or numerically indistinguishable from collinear.
  if (determinant <= Number.EPSILON * variance ** 2) return null;
  const cx = (yy * xSquaredDistance - xy * ySquaredDistance) / (2 * determinant);
  const cy = (xx * ySquaredDistance - xy * xSquaredDistance) / (2 * determinant);
  const radius = Math.sqrt(variance / points.length + cx * cx + cy * cy);
  return { center: [meanX + cx, meanY + cy], radius };
}

function windsOnce(points: readonly Point[], [cx, cy]: Point): boolean {
  const last = points.at(-1);
  if (!last) return false;
  let previous = Math.atan2(last[1] - cy, last[0] - cx);
  let direction = 0;
  let seamCrossings = 0;
  for (const [x, y] of points) {
    const angle = Math.atan2(y - cy, x - cx);
    const delta = angle - previous;
    const crossesSeam = Math.abs(delta) > Math.PI;
    const step = crossesSeam ? delta - Math.sign(delta) * FULL_TURN_RADIANS : delta;
    if (step === 0 || Math.abs(step) > MAX_GAP_RADIANS || step * direction < 0) return false;
    if (crossesSeam) seamCrossings += 1;
    direction = Math.sign(step);
    previous = angle;
  }
  // Strictly ordered rays over exactly one turn exclude duplicates, zero edges and
  // crossings: each edge lies in its own angular sector of width less than π.
  return seamCrossings === 1;
}

function checkedDiameter({ points, extent, planeError }: NonNullable<ReturnType<typeof projectLoop>>) {
  // Normalize the fit to the rim's extent before accumulating squared distances.
  const scaled = points.map(([x, y]): Point => [x / extent, y / extent]);
  const circle = fitCircle(scaled);
  if (!circle) return null;
  const diameter = 2 * circle.radius * extent;
  if (!(diameter > 0 && Number.isFinite(diameter))) return null;
  if (planeError > Math.min(MAX_PLANE_ERROR_MM, (diameter / 2) * MAX_RADIAL_ERROR_FRACTION)) return null;
  const maxError = Math.min(circle.radius * MAX_RADIAL_ERROR_FRACTION, MAX_RADIAL_ERROR_MM / extent);
  const [cx, cy] = circle.center;
  // Check every geometric radial error, not the algebraic residual or an average.
  const round = scaled.every(([x, y]) => Math.abs(Math.hypot(x - cx, y - cy) - circle.radius) <= maxError);
  return round && windsOnce(scaled, circle.center) ? diameter : null;
}

/** Diameter in world mm of an ordered, implicitly closed boundary, or null if it is not a full circular rim. */
export function rimDiameter(loop: readonly Vector[], normal: Vector): number | null {
  const [origin] = loop;
  if (!origin || loop.length < MIN_RIM_VERTICES) return null;
  const basis = planeBasis(normal);
  if (!basis) return null;
  const projected = projectLoop(loop, origin, basis);
  return projected ? checkedDiameter(projected) : null;
}
