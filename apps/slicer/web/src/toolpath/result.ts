import {
  type DrawLines,
  FILAMENT_IDS,
  isToolpathFailure,
  PURPOSES,
  TOOLPATH_LAYERS,
  TOOLPATH_SEGMENTS,
  type Toolpath,
  type ToolpathResult,
} from "./format";
import { validMoveOrder } from "./move-order";
import { validTravel } from "./travel-result";

type WorkerResult = ToolpathResult | { readonly status: "failed" };

function fields(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function validSegments(points: Float32Array, ends: Uint32Array, layers: number) {
  if (!(points.buffer instanceof ArrayBuffer) || !(ends.buffer instanceof ArrayBuffer)) return false;
  const count = points.length / 6;
  return Number.isInteger(count) && count > 0 && validEnds(ends, layers, count);
}

function validEnds(ends: Uint32Array, layers: number, count: number) {
  if (ends.length !== layers || ends.at(-1) !== count) return false;
  let prior = 0;
  for (const end of ends) {
    if (end < prior || end > count) return false;
    prior = end;
  }
  return true;
}

function drawLines(value: unknown, layers: number): value is DrawLines {
  if (!fields(value) || !PURPOSES.some((purpose) => purpose === value["purpose"])) return false;
  const { filament, points, ends, ordinals } = value;
  return (
    (filament === undefined || FILAMENT_IDS.some((id) => id === filament)) &&
    points instanceof Float32Array &&
    ends instanceof Uint32Array &&
    validSegments(points, ends, layers) &&
    validOrdinals(ordinals, points.length / 6)
  );
}

function validOrdinals(value: unknown, count: number) {
  return (
    value instanceof Uint32Array &&
    value.buffer instanceof ArrayBuffer &&
    value.length === count &&
    value.buffer.byteLength === value.byteLength
  );
}

function layerHeights(value: unknown): value is Float64Array<ArrayBuffer> {
  if (!(value instanceof Float64Array) || !(value.buffer instanceof ArrayBuffer)) return false;
  if (!value.length || value.length > TOOLPATH_LAYERS) return false;
  let z = -Infinity;
  for (const height of value) {
    if (!Number.isFinite(height) || height <= z) return false;
    z = height;
  }
  return true;
}

function validBatches(lines: readonly DrawLines[]) {
  const filaments = new Set(lines.map(({ filament }) => filament));
  if (filaments.has(undefined) ? filaments.size !== 1 : filaments.size !== FILAMENT_IDS.length) return false;
  const keys = new Set(lines.map(({ purpose, filament }) => `${purpose}:${filament}`));
  return keys.size === lines.length;
}

function buffers(lines: readonly unknown[], length: number) {
  if (!lines.length || lines.length > PURPOSES.length * FILAMENT_IDS.length) return;
  const parsed: DrawLines[] = [];
  let segments = 0;
  for (const line of lines) {
    if (!drawLines(line, length)) return;
    segments += line.points.length / 6;
    if (segments > TOOLPATH_SEGMENTS) return;
    parsed.push(line);
  }
  return validBatches(parsed) && validMoveOrder(parsed, length, segments) ? { lines: parsed, segments } : undefined;
}

function validCommandedFeed(value: unknown, segments: number): value is Toolpath["commandedFeedMmPerSecond"] {
  if (value === null) return true;
  return (
    value instanceof Float64Array &&
    value.buffer instanceof ArrayBuffer &&
    value.length === segments &&
    value.buffer.byteLength === value.byteLength &&
    value.every((rate) => Number.isFinite(rate) && rate > 0)
  );
}

function parsePath(path: unknown): Toolpath | undefined {
  if (!fields(path)) return;
  const { heights, lines, travel, commandedFeedMmPerSecond } = path;
  if (!layerHeights(heights) || !Array.isArray(lines)) return;
  const parsed = buffers(lines, heights.length);
  if (!parsed || !validTravel(travel, heights, parsed.lines)) return;
  if (!validCommandedFeed(commandedFeedMmPerSecond, parsed.segments)) return;
  return { heights, lines: parsed.lines, travel, commandedFeedMmPerSecond };
}

export function toolpathAnswer(value: unknown): WorkerResult {
  if (!fields(value)) return { status: "failed" };
  const { status } = value;
  if (isToolpathFailure(status)) return { status };
  if (status === "capacity") return { status: "toolpath-large" };
  const path = status === "toolpath" ? parsePath(value["path"]) : undefined;
  return path ? { status: "toolpath", path } : { status: "failed" };
}
