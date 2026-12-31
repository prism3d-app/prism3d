import type { Bounds, Sight, Vector } from "@prism3d/shared/viewport";
import { center, corners, dot, subtract } from "../../../../../../shared/web/src/viewport/geometry";
import { cross } from "../../measure/mesh-triangles";
import type { PlacementAxis, PlacementMode } from "./placement-state";

type Pixel = readonly [number, number];
type AxisIndex = 0 | 1 | 2;
export const handleAxes = ["x", "y", "z"] as const;
const axes: readonly [Vector, Vector, Vector] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
const colors = ["#F17B60", "#55D897", "#77BCFD"] as const;
const segments = 48;
const markLength = 54;
const pickMin = 4;

function add(a: Vector, b: Vector, factor: number): Vector {
  return [a[0] + b[0] * factor, a[1] + b[1] * factor, a[2] + b[2] * factor];
}

function projection(sight: Sight, pivot: Vector, axis: Vector) {
  const point = sight.place(pivot);
  return subtract(sight.place(add(pivot, axis, 1)), point);
}

function pixel([x, y]: Vector): Pixel {
  return [x, y];
}

function path(points: readonly Pixel[], close = false) {
  return points.map(([x, y], i) => `${i ? "L" : "M"}${x},${y}`).join(" ") + (close ? " Z" : "");
}

function ring(sight: Sight, pivot: Vector, index: AxisIndex) {
  const u = axes[index === 2 ? 0 : ((index + 1) as AxisIndex)];
  const v = cross(axes[index], u);
  const radius = (0.7 * markLength) / sight.scale;
  const points = Array.from({ length: segments }, (_, i) => {
    const angle = (i * 2 * Math.PI) / segments;
    return pixel(sight.place(add(add(pivot, u, Math.cos(angle) * radius), v, Math.sin(angle) * radius)));
  });
  return path(points, true);
}

function arrow(from: Pixel, to: Pixel, square: boolean) {
  const x = to[0] - from[0];
  const y = to[1] - from[1];
  const length = Math.hypot(x, y);
  if (length < pickMin) return "";
  if (square) {
    const [u, v] = to;
    return `${path([from, to])} M${u - 4},${v - 4} h8 v8 h-8 Z`;
  }
  const ux = x / length;
  const uy = y / length;
  const [u, v] = to;
  return path([
    from,
    to,
    [u - 11 * ux + 4 * uy, v - 11 * uy - 4 * ux],
    to,
    [u - 11 * ux - 4 * uy, v - 11 * uy + 4 * ux],
  ]);
}

export function placementHandles(sight: Sight, bounds: Bounds, mode: PlacementMode) {
  const pivot = center(bounds);
  const at = pixel(sight.place(pivot));
  const extent = subtract(bounds[1], bounds[0]);
  return handleAxes.map((axis, i) => {
    const index = i as AxisIndex;
    const normal = axes[index];
    const unit = projection(sight, pivot, normal);
    const length = mode === "scale" ? Math.max((extent[index] * sight.scale) / 2, 27) : markLength;
    const end = pixel(add([at[0], at[1], 0], unit, length / sight.scale));
    const visibleRing = Math.abs(dot(normal, sight.toward)) > 0.09;
    return {
      axis,
      color: colors[index],
      d: mode === "rotate" ? (visibleRing ? ring(sight, pivot, index) : "") : arrow(at, end, mode === "scale"),
    };
  });
}

export function outline(sight: Sight, bounds: Bounds) {
  const points = corners(bounds).map((point) => sight.place(point));
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

function planeVector(sight: Sight, at: Pixel, pivot: Vector, axis: Vector) {
  const denom = dot(sight.toward, axis);
  if (Math.abs(denom) <= 0.09) return;
  const ray = subtract(sight.under(...at), pivot);
  return add(ray, sight.toward, -dot(ray, axis) / denom);
}

function turning(sight: Sight, start: Pixel, pivot: Vector, around: Vector, at: Pixel) {
  const first = planeVector(sight, start, pivot, around);
  const next = planeVector(sight, at, pivot, around);
  if (!first || !next) return 0;
  return (Math.atan2(dot(around, cross(first, next)), dot(first, next)) * 180) / Math.PI;
}

export function dragStartValue(mode: PlacementMode, axis: PlacementAxis, values: Vector) {
  return mode === "rotate" ? 0 : values[handleAxes.indexOf(axis) as AxisIndex];
}

export function dragValue(
  sight: Sight,
  bounds: Bounds,
  mode: PlacementMode,
  axis: PlacementAxis,
  value: number,
  start: Pixel,
  at: Pixel,
) {
  const index = handleAxes.indexOf(axis) as AxisIndex;
  const along = axes[index];
  const pivot = center(bounds);
  if (mode === "rotate") return value + turning(sight, start, pivot, along, at);
  const [x, y] = projection(sight, pivot, along);
  const lengthSquared = x * x + y * y;
  if (lengthSquared < (sight.scale * 0.05) ** 2) return value;
  const mm = ((at[0] - start[0]) * x + (at[1] - start[1]) * y) / lengthSquared;
  if (mode === "move") return value + mm;
  const half = Math.max(subtract(bounds[1], bounds[0])[index] / 2, 27 / sight.scale);
  return Math.max(0.01, value * (1 + mm / half));
}
