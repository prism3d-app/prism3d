import { isRecord } from "@prism3d/shared/cad/shape";
import { type Bounds, boundsOf, fitsScene, type ViewBody } from "@prism3d/shared/viewport";
import type { Bed, Settings } from "../import/settings";
import { placedMeshBounds } from "./placed-mesh-bounds";
import { type Draw, drawParts } from "./preview-occurrences";
import { type PreviewOccurrence, PreviewSelection, validSelection } from "./preview-selection";
import type { Model } from "./read-model";
import { type Occurrence, originalParts, plateOrigin } from "./source-parts";

export type PlatePreview =
  | {
      readonly status: "ready";
      readonly bodies: readonly ViewBody[];
      readonly area: Bounds;
      readonly bed: Bed;
      readonly sourceBed?: true;
      readonly occurrences: readonly PreviewOccurrence[];
    }
  | { readonly status: "too-large" | "unavailable" };

const MAX_DRAW_COPY_BYTES = 96 * 1024 * 1024;
// Stop expanding a mixed-source projection at the viewport's body limit, before copying geometry.
export const MAX_PREVIEW_BODIES = 2_048;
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
  readonly bed?: Bed;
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

export function drawablePlacement(value: unknown) {
  return (
    value === undefined || (Array.isArray(value) && value.length === 4 && value.every((axis) => coordinates(axis, 3)))
  );
}

function drawBody(value: unknown) {
  return (
    isRecord(value) &&
    typeof value["id"] === "string" &&
    geometry(value["geometry"]) &&
    drawablePlacement(value["transform"])
  );
}

function boundedPolygon(bed: unknown) {
  return Array.isArray(bed) && bed.length >= 3 && bed.length <= 256 && bed.every((value) => coordinates(value, 2));
}

function boundedArea(area: unknown) {
  return Array.isArray(area) && area.length === 2 && area.every((value) => coordinates(value, 3));
}

function drawable({ bodies, bed, area, occurrences }: Extract<PlatePreview, { status: "ready" }>) {
  return (
    Array.isArray(bodies) &&
    bodies.every(drawBody) &&
    fitsCopy(bodies) &&
    boundedPolygon(bed) &&
    boundedArea(area) &&
    validSelection(occurrences, bodies, boundedArea)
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
  const bed = model.format === "3mf" ? model.project.bed : undefined;
  return {
    printer: label(settings.get("printer_model")) ?? label(settings.get("printer_settings_id")),
    surface: label(settings.get("curr_bed_type")),
    material: label(Array.isArray(material) ? material[0] : material),
    process: layer(settings),
    ...(bed && { bed }),
  };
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

function describe(rows: readonly Draw[]) {
  const selection = new PreviewSelection();
  let occupied: Bounds | null = null;
  for (const [index, row] of rows.entries()) {
    const { geometry, transform } = row.body;
    const bounds = row.bounds ?? (transform ? placedMeshBounds(geometry, transform) : boundsOf(geometry));
    if (!bounds) continue;
    selection.add(row, index, bounds, expand);
    occupied = expand(occupied, bounds);
  }
  const box: Bounds = occupied ?? [
    [0, 0, 0],
    [1, 1, 0],
  ];
  return { box, occurrences: selection.occurrences };
}

function hasPlate(model: Model, plate: number | null) {
  if (plate === null) return true;
  return model.format === "3mf" ? model.project.plates.some((entry) => entry.number === plate) : plate === 1;
}

export function previewPlate(
  model: Model,
  number: number | null,
  parts: Iterable<Occurrence> = originalParts(model, 0, number, ""),
): PlatePreview {
  if (!hasPlate(model, number)) return { status: "unavailable" };
  const rows: Draw[] = [];
  for (const row of drawParts(parts)) {
    if (rows.length >= MAX_PREVIEW_BODIES) return { status: "too-large" };
    rows.push(row);
  }
  const bodies = rows.map(({ body }) => body);
  if (!fitsCopy(bodies)) return { status: "too-large" };
  const { box, occurrences } = describe(rows);
  const source = model.format === "3mf" && plateOrigin(model, number) ? model.project.bed : undefined;
  const bed = source ?? rectangularBed(box);
  const low = Math.min(0, box[0][2]);
  const high = Math.max(0, box[1][2]);
  return {
    status: "ready",
    bodies,
    bed,
    ...(source && { sourceBed: true }),
    area: bedBounds(bed, [low, high]),
    occurrences,
  };
}
