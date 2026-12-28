import type { ReadThreeMf } from "@prism3d/shared/three-mf";

export type Model = Extract<ReadThreeMf, { status: "ready" }>;
export type Setting = string | number | boolean;
export type Settings = ReadonlyMap<string, Setting | readonly Setting[]>;
export type Point = readonly [number, number];
export type Bed = readonly Point[];
export type Warning =
  | { readonly kind: "modifier"; readonly object: number | null }
  | { readonly kind: "settings"; readonly path: string; readonly key: string | null }
  | { readonly kind: "layout"; readonly plates: readonly number[] }
  | { readonly kind: "feature"; readonly path: string; readonly feature: string };

// A profile normally contains hundreds of keys and small per-filament arrays. Also bound the number of
// warnings a hostile file can cause: a profile beyond these limits is one unsupported item, not a partial preset.
const MAX_KEYS = 4096;
const MAX_ITEMS = 1024;
const MAX_LENGTH = 128 * 1024;
const MAX_BED_POINTS = 256;
const MAX_BED_MM = 100_000;

function scalar(value: unknown): value is Setting {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.length <= MAX_LENGTH;
  return typeof value === "boolean";
}

function jsonEntries(text: string): [string, unknown][] | null {
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return Object.entries(parsed);
}

function iniEntries(text: string) {
  const entries: [string, string][] = [];
  for (const [raw] of text.matchAll(/[^\r\n]+/g)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const equal = line.indexOf("=");
    if (equal < 1 || entries.length === MAX_KEYS) return null;
    entries.push([line.slice(0, equal).trim(), line.slice(equal + 1).trim()]);
  }
  return entries;
}

function setting(value: unknown): value is Setting | readonly Setting[] {
  return scalar(value) || (Array.isArray(value) && value.length <= MAX_ITEMS && value.every(scalar));
}

function entriesOf(bytes: Uint8Array, format: "json" | "ini") {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const entries = format === "json" ? jsonEntries(text) : iniEntries(text);
    return entries && entries.length <= MAX_KEYS ? entries : null;
  } catch {
    return null;
  }
}

/** Read settings as inert source data. They are neither an active profile nor commands to execute. */
export function settings(model: Model, warnings: Warning[]) {
  const values = new Map<string, Setting | readonly Setting[]>();
  const config = model.metadata.get("metadata/project_settings.config");
  const part = config ?? model.metadata.get("metadata/slic3r_pe.config");
  if (!part) return values;
  const path = part.path;
  const entries = entriesOf(part.bytes, config ? "json" : "ini");
  if (!entries) {
    warnings.push({ kind: "settings", path, key: null });
    return values;
  }
  for (const [key, value] of entries) {
    if (!setting(value) || values.has(key)) warnings.push({ kind: "settings", path, key });
    else values.set(key, value);
  }
  return values;
}

function coordinate(word: string) {
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(word)) return null;
  const value = Number(word);
  return Math.abs(value) <= MAX_BED_MM ? value : null;
}

function point(value: Setting): Point | null {
  if (typeof value !== "string") return null;
  const [x, y, extra] = value.trim().split("x");
  if (!x || !y || extra !== undefined) return null;
  const a = coordinate(x);
  const b = coordinate(y);
  return a !== null && b !== null ? [a, b] : null;
}

export function bedShape(values: Settings): Bed | null {
  const value = values.get("printable_area") ?? values.get("bed_shape");
  const list = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(list) || list.length < 3 || list.length > MAX_BED_POINTS) return null;
  const points: Point[] = [];
  for (const item of list) {
    const xy = point(item);
    if (!xy) return null;
    points.push(xy);
  }
  return points;
}
