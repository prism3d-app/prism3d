import type { OcctKernel, ShapeHandle } from "occt-wasm";
import { EngineFailure, type MeasurePart, type Point } from "./engine";

type Kind = MeasurePart["kind"];

const isMagnitude = (value: number) => Number.isFinite(value) && value >= 0;

function isMeasurement(value: number | Point | undefined) {
  return typeof value === "number" ? isMagnitude(value) : value?.every(isMagnitude) === true;
}

export function measured<T extends number | Point>(work: () => T | undefined): T | undefined {
  try {
    const value = work();
    return isMeasurement(value) ? value : undefined;
  } catch (error) {
    if (error instanceof EngineFailure && error.reason === "impossible") return undefined;
    throw error;
  }
}

export function boundsOf(kernel: OcctKernel, shape: ShapeHandle): readonly [Point, Point] {
  const { xmin, ymin, zmin, xmax, ymax, zmax } = kernel.getBoundingBox(shape, {
    precise: true,
    useTriangulation: false,
  });
  return [
    [xmin, ymin, zmin],
    [xmax, ymax, zmax],
  ];
}

export function sizeOf(kernel: OcctKernel, shape: ShapeHandle): Point {
  const [[xmin, ymin, zmin], [xmax, ymax, zmax]] = boundsOf(kernel, shape);
  return [xmax - xmin, ymax - ymin, zmax - zmin];
}

// Check the kinds before fetching geometry data, which can copy a whole spline.
export function radiusOf(kernel: OcctKernel, shape: ShapeHandle, kind: Kind) {
  if (kind === "face" && kernel.surfaceType(shape) === "cylinder") {
    const surface = kernel.surfaceData(shape);
    return surface.kind === "cylinder" ? surface.radius : undefined;
  }
  if (kind === "edge" && kernel.curveType(shape) === "circle") {
    const curve = kernel.curveData(shape);
    return curve.kind === "circle" ? curve.radius : undefined;
  }
  return undefined;
}

function directionOf(kernel: OcctKernel, shape: ShapeHandle, kind: Kind) {
  if (kind === "face" && kernel.surfaceType(shape) === "plane") {
    const surface = kernel.surfaceData(shape);
    return surface.kind === "plane" ? surface.normal : undefined;
  }
  if (kind === "edge" && kernel.curveType(shape) === "line") {
    const curve = kernel.curveData(shape);
    return curve.kind === "line" ? curve.direction : undefined;
  }
  return undefined;
}

export function angleBetween(kernel: OcctKernel, first: ShapeHandle, second: ShapeHandle, kind: Kind) {
  const a = directionOf(kernel, first, kind);
  const b = directionOf(kernel, second, kind);
  if (!a || !b) return undefined;
  const cross = Math.hypot(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
  const dot = Math.abs(a.x * b.x + a.y * b.y + a.z * b.z);
  if (!Number.isFinite(cross) || !Number.isFinite(dot) || (cross === 0 && dot === 0)) return undefined;
  // atan2 also keeps precision near parallel, and the absolute dot ignores orientation.
  return (Math.atan2(cross, dot) * 180) / Math.PI;
}
