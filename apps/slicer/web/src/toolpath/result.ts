import {
  type DrawLines,
  FILAMENT_IDS,
  isToolpathFailure,
  PURPOSES,
  SPEED_SLOTS,
  type SpeedBand,
  type SpeedSlot,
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

function validAttribution(filament: unknown, speedSlot: unknown) {
  return (
    (filament === undefined || FILAMENT_IDS.some((id) => id === filament)) &&
    (speedSlot === undefined || isSpeedSlot(speedSlot))
  );
}

function drawLines(value: unknown, layers: number): value is DrawLines {
  if (!fields(value) || !PURPOSES.some((purpose) => purpose === value["purpose"])) return false;
  const { filament, speedSlot, points, ends, ordinals } = value;
  return (
    validAttribution(filament, speedSlot) &&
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

function validBatches(lines: readonly DrawLines[], bands: readonly SpeedBand[] | null) {
  const filaments = new Set(lines.map(({ filament }) => filament));
  if (filaments.has(undefined) ? filaments.size !== 1 : filaments.size !== FILAMENT_IDS.length) return false;
  const slots = new Set(lines.map(({ speedSlot }) => speedSlot));
  const expected = bands?.map(({ slot }) => slot) ?? [undefined];
  if (slots.size !== expected.length || !expected.every((slot) => slots.has(slot))) return false;
  const keys = new Set(lines.map(({ purpose, filament, speedSlot }) => `${purpose}:${filament}:${speedSlot}`));
  return keys.size === lines.length;
}

function buffers(lines: readonly unknown[], length: number, bands: readonly SpeedBand[] | null) {
  if (!lines.length || lines.length > PURPOSES.length * FILAMENT_IDS.length * (bands?.length ?? 1)) return;
  const parsed: DrawLines[] = [];
  let segments = 0;
  for (const line of lines) {
    if (!drawLines(line, length)) return;
    segments += line.points.length / 6;
    if (segments > TOOLPATH_SEGMENTS) return;
    parsed.push(line);
  }
  return validBatches(parsed, bands) && validMoveOrder(parsed, length, segments) ? parsed : undefined;
}

function isSpeedSlot(value: unknown): value is SpeedSlot {
  return SPEED_SLOTS.some((slot) => value === slot);
}

function positiveRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function readBand(value: unknown): SpeedBand | undefined {
  if (!fields(value)) return;
  const { slot, low, high } = value;
  if (!isSpeedSlot(slot) || !positiveRate(low) || !positiveRate(high) || high < low) return;
  return { slot, low, high };
}

function followsBand(band: SpeedBand, prior: SpeedBand | undefined) {
  return !prior || (band.slot > prior.slot && band.low > prior.high);
}

function readBands(value: unknown) {
  if (value === null) return null;
  if (!Array.isArray(value) || !value.length || value.length > SPEED_SLOTS.length) return;
  const bands: SpeedBand[] = [];
  for (const raw of value) {
    const band = readBand(raw);
    if (!band || !followsBand(band, bands.at(-1))) return;
    bands.push(band);
  }
  return bands;
}

function parsePath(path: unknown): Toolpath | undefined {
  if (!fields(path)) return;
  const { heights, lines, travel } = path;
  if (!layerHeights(heights) || !Array.isArray(lines)) return;
  const bands = readBands(path["speedBands"]);
  if (bands === undefined) return;
  const parsed = buffers(lines, heights.length, bands);
  if (!parsed || !validTravel(travel, heights, parsed)) return;
  return { heights, lines: parsed, travel, speedBands: bands };
}

export function toolpathAnswer(value: unknown): WorkerResult {
  if (!fields(value)) return { status: "failed" };
  const { status } = value;
  if (isToolpathFailure(status)) return { status };
  if (status === "capacity") return { status: "toolpath-large" };
  const path = status === "toolpath" ? parsePath(value["path"]) : undefined;
  return path ? { status: "toolpath", path } : { status: "failed" };
}
