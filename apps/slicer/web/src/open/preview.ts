import { isRecord } from "@prism3d/shared/cad/shape";
import {
  type Bounds,
  bodyId,
  boundsOf,
  fitsScene,
  type Geometry,
  type Transform,
  type ViewBody,
} from "@prism3d/shared/viewport";
import type { Plate } from "../import/layout";
import type { Project } from "../import/plates";
import type { Bed, Point, Settings } from "../import/settings";
import type { Model } from "./read-model";

export type PlatePreview =
  | { readonly status: "ready"; readonly bodies: readonly ViewBody[]; readonly area: Bounds; readonly bed: Bed }
  | { readonly status: "too-large" | "unavailable" };

const MAX_DRAW_COPY_BYTES = 96 * 1024 * 1024;
// Far above import's coordinate limits, but small enough for grid arithmetic to advance.
const MAX_PREVIEW_COORDINATE_MM = 1e12;

/** Structured clone copies backing buffers, including unused capacity of a typed-array view. */
function fitsCopy(bodies: readonly ViewBody[]) {
  if (!fitsScene(bodies)) return false;
  const buffers = new Set<ArrayBufferLike>();
  let bytes = 0;
  for (const {
    geometry: { points, triangles },
  } of bodies) {
    for (const data of [points, triangles]) {
      if (!data || buffers.has(data.buffer)) continue;
      buffers.add(data.buffer);
      bytes += data.buffer.byteLength;
      if (bytes > MAX_DRAW_COPY_BYTES) return false;
    }
  }
  return true;
}

/** A display summary, not presets. Show only the model's recognized source fields. */
export interface SourceSettings {
  readonly printer: string | null;
  readonly surface: string | null;
  readonly material: string | null;
  readonly process: string | null;
}

function coordinates(value: unknown, length: number) {
  return (
    Array.isArray(value) &&
    value.length === length &&
    value.every(
      (coordinate: unknown) => typeof coordinate === "number" && Math.abs(coordinate) <= MAX_PREVIEW_COORDINATE_MM,
    )
  );
}

function geometry(value: unknown) {
  return (
    isRecord(value) &&
    value["points"] instanceof Float32Array &&
    (value["triangles"] === undefined || value["triangles"] instanceof Uint32Array)
  );
}

function placement(value: unknown) {
  return (
    value === undefined || (Array.isArray(value) && value.length === 4 && value.every((axis) => coordinates(axis, 3)))
  );
}

function drawBody(value: unknown) {
  return (
    isRecord(value) && typeof value["id"] === "string" && geometry(value["geometry"]) && placement(value["transform"])
  );
}

function boundedPolygon(bed: unknown) {
  return Array.isArray(bed) && bed.length >= 3 && bed.length <= 256 && bed.every((value) => coordinates(value, 2));
}

function drawable(result: Extract<PlatePreview, { status: "ready" }>) {
  const { bodies, bed, area } = result;
  return (
    Array.isArray(bodies) &&
    bodies.every(drawBody) &&
    fitsCopy(bodies) &&
    boundedPolygon(bed) &&
    Array.isArray(area) &&
    area.length === 2 &&
    area.every((value) => coordinates(value, 3))
  );
}

/** The reply is a projection, not a trusted source for layout or renderer input. */
export function usablePreview(result: PlatePreview): PlatePreview {
  if (result?.status === "too-large") return result;
  return result?.status === "ready" && drawable(result) ? result : { status: "unavailable" };
}

function label(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 80) : null;
}

function layer(settings: Settings) {
  const value = settings.get("layer_height");
  const height = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(height) && height > 0 ? `${height} mm · From file` : label(settings.get("print_settings_id"));
}

export function sourceSettings(model: Model): SourceSettings {
  const settings: Settings = model.format === "3mf" ? model.project.settings : new Map();
  const material = settings.get("filament_type");
  return {
    printer: label(settings.get("printer_model")) ?? label(settings.get("printer_settings_id")),
    surface: label(settings.get("curr_bed_type")),
    material: label(Array.isArray(material) ? material[0] : material),
    process: layer(settings),
  };
}

function transform(matrix: readonly number[], [x, y]: Point): Transform {
  const [a = 1, b = 0, c = 0, d = 0, e = 1, f = 0, g = 0, h = 0, i = 1, u = 0, v = 0, w = 0] = matrix;
  return [
    [a, b, c],
    [d, e, f],
    [g, h, i],
    [u - x, v - y, w],
  ];
}

function rectangularBed([[x, y], [right, back]]: Bounds): Bed {
  const padding = Math.max(right - x, back - y, 1) * 0.15;
  return [
    [x - padding, y - padding],
    [right + padding, y - padding],
    [right + padding, back + padding],
    [x - padding, back + padding],
  ];
}

function boundsOfMesh(bodies: readonly ViewBody[]): Bounds {
  let box: Bounds | null = null;
  for (const { geometry } of bodies) {
    const bound = boundsOf(geometry);
    if (bound) box = expand(box, bound);
  }
  return (
    box ?? [
      [0, 0, 0],
      [1, 1, 0],
    ]
  );
}

function expand(box: Bounds | null, bound: Bounds): Bounds {
  if (!box) return bound;
  const [low, high] = box;
  const [a, b] = bound;
  return [
    [Math.min(low[0], a[0]), Math.min(low[1], a[1]), Math.min(low[2], a[2])],
    [Math.max(high[0], b[0]), Math.max(high[1], b[1]), Math.max(high[2], b[2])],
  ];
}

function bedBounds(bed: Bed, height: readonly [number, number] = [0, 0]): Bounds {
  const xs = bed.map(([x]) => x);
  const ys = bed.map(([, y]) => y);
  return [
    [Math.min(...xs), Math.min(...ys), height[0]],
    [Math.max(...xs), Math.max(...ys), height[1]],
  ];
}

function projectPlate(project: Project, plate: Plate): PlatePreview {
  const offset = plate.origin ?? [0, 0];
  const geometry = new Map<Geometry, Geometry>();
  const bodies = plate.items.flatMap(({ index, parts }) =>
    parts.map(({ mesh, matrix }, occurrence): ViewBody => {
      const draw = geometry.get(mesh) ?? { points: mesh.points, triangles: mesh.triangles };
      geometry.set(mesh, draw);
      return { id: bodyId(`3mf:${index}:${occurrence}`), geometry: draw, transform: transform(matrix, offset) };
    }),
  );
  if (!fitsCopy(bodies)) return { status: "too-large" };
  let placed: Bounds | null = null;
  for (const { parts } of plate.items) {
    for (const {
      bounds: { lower, upper },
    } of parts) {
      const [x = 0, y = 0, z = 0] = lower;
      const [a = 0, b = 0, c = 0] = upper;
      placed = expand(placed, [
        [x - offset[0], y - offset[1], z],
        [a - offset[0], b - offset[1], c],
      ]);
    }
  }
  const low = Math.min(0, placed?.[0][2] ?? 0);
  const high = Math.max(0, placed?.[1][2] ?? 0);
  const bed =
    (plate.origin && project.bed) ||
    rectangularBed(
      placed ?? [
        [0, 0, 0],
        [1, 1, 0],
      ],
    );
  return { status: "ready", bodies, bed, area: bedBounds(bed, [low, high]) };
}

function emptyPreview(model: Model): PlatePreview {
  const bed =
    (model.format === "3mf" && model.project.bed) ||
    rectangularBed([
      [0, 0, 0],
      [1, 1, 0],
    ]);
  return { status: "ready", bodies: [], bed, area: bedBounds(bed) };
}

export function previewPlate(model: Model, number: number | null): PlatePreview {
  if (number === null) return emptyPreview(model);
  if (model.format === "3mf") {
    const plate = model.project.plates.find((plate) => plate.number === number);
    return plate ? projectPlate(model.project, plate) : { status: "unavailable" };
  }
  if (number !== 1) return { status: "unavailable" };
  const bodies: ViewBody[] =
    model.format === "stl"
      ? [{ id: bodyId("stl:0"), geometry: { points: model.mesh.points } }]
      : model.bodies.map((body, index) => ({
          id: bodyId("id" in body ? `cad:${body.id}` : `step:${index}`),
          geometry: body.mesh,
        }));
  if (!fitsCopy(bodies)) return { status: "too-large" };
  const box = boundsOfMesh(bodies);
  const bed = rectangularBed(box);
  return { status: "ready", bodies, bed, area: bedBounds(bed, [Math.min(0, box[0][2]), Math.max(0, box[1][2])]) };
}
