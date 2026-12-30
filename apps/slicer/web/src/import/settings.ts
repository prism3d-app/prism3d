import type { ReadThreeMf } from "@prism3d/shared/three-mf";

export type Model = Extract<ReadThreeMf, { status: "ready" }>;
export type Setting = string | number | boolean;
export type Settings = ReadonlyMap<string, Setting | readonly Setting[]>;
export type Point = readonly [number, number];
export type Bed = readonly Point[];
export type Warning =
  | { readonly kind: "collapsed"; readonly path: string; readonly object: number; readonly count: number }
  | {
      readonly kind: "paint";
      readonly path: string;
      readonly object: number;
      readonly attribute: string;
      readonly count: number;
    }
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

function iniEntry(raw: string): [string, string] | "invalid" | null {
  const line = raw.trim();
  if (!line || line.startsWith("#")) return null;
  // PrusaSlicer serializes profile options as "; key = value" (the same syntax used in G-code).
  // Its header and prose comments don't have an option identifier before the first equals sign.
  const comment = line.startsWith(";");
  const option = comment ? line.slice(1).trimStart() : line;
  const equal = option.indexOf("=");
  const key = option.slice(0, equal).trimEnd();
  if (equal > 0 && /^[a-z][a-z0-9_]*$/i.test(key)) return [key, option.slice(equal + 1).trim()];
  return comment ? null : "invalid";
}

function iniEntries(text: string) {
  const entries: [string, string][] = [];
  for (const [raw] of text.matchAll(/[^\r\n]+/g)) {
    const entry = iniEntry(raw);
    if (!entry) continue;
    if (entry === "invalid" || entries.length === MAX_KEYS) return null;
    entries.push(entry);
  }
  return entries.length ? entries : null;
}

function setting(value: unknown): value is Setting | readonly Setting[] {
  return scalar(value) || (Array.isArray(value) && value.length <= MAX_ITEMS && value.every(scalar));
}

function entriesOf(bytes: Uint8Array, format: "json" | "ini") {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const entries = format === "json" ? jsonEntries(text) : iniEntries(text);
    return entries && entries.length <= MAX_KEYS ? entries : null;
  } catch (error) {
    if (error instanceof RangeError) throw error;
    return null;
  }
}

function profileValues(bytes: Uint8Array, path: string, format: "json" | "ini", warnings: Warning[]) {
  const values = new Map<string, Setting | readonly Setting[]>();
  const entries = entriesOf(bytes, format);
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

// Keep these source files intact. None is a replacement for a profile or object table.
const unsupportedSettings = new Set([
  "metadata/prusaslicer3_project.json",
  "metadata/layer_heights_profile.txt",
  "metadata/layer_config_ranges.xml",
  "metadata/custom_gcode_per_layer.xml",
  "metadata/slic3r_pe_layer_heights_profile.txt",
  "metadata/prusa_slicer_layer_config_ranges.xml",
  "metadata/prusa_slicer_custom_gcode_per_print_z.xml",
  "metadata/filament_sequence.json",
  "metadata/brim_ear_points.txt",
  "metadata/cut_information.xml",
  "metadata/prusa_slicer_cut_information.xml",
  "metadata/prusa_slicer_wipe_tower_information.xml",
  "metadata/slic3r_pe_sla_support_points.txt",
  "metadata/slic3r_pe_sla_drain_holes.txt",
]);
const embeddedPreset = /^metadata\/(?:process|filament|machine)_settings_[1-9]\d*\.config$/;

function reportUnsupportedSettings(metadata: Model["metadata"], warnings: Warning[]) {
  let found = false;
  for (const [name, { path }] of metadata) {
    if (!unsupportedSettings.has(name) && !embeddedPreset.test(name)) continue;
    warnings.push({ kind: "settings", path, key: null });
    found = true;
  }
  return found;
}

/** Prefer the Bambu/Orca file for each role, but account for every recognized project part. */
export function projectParts({ metadata }: Model, warnings: Warning[]) {
  const json = metadata.get("metadata/project_settings.config");
  const ini = metadata.get("metadata/slic3r_pe.config");
  const model = metadata.get("metadata/model_settings.config");
  const prusaModel = metadata.get("metadata/slic3r_pe_model.config");
  for (const skipped of [json && ini, model && prusaModel]) {
    if (skipped) warnings.push({ kind: "settings", path: skipped.path, key: null });
  }
  const unsupported = reportUnsupportedSettings(metadata, warnings);
  const profile = json ? { ...json, format: "json" as const } : ini && { ...ini, format: "ini" as const };
  const table = model ?? prusaModel;
  return { profile, table, isSlicerProject: [profile, table, unsupported].some(Boolean) };
}

export type ProjectParts = ReturnType<typeof projectParts>;

/** Read settings as inert source data. They are neither an active profile nor commands to execute. */
export function settings(profile: ProjectParts["profile"], warnings: Warning[]): { values: Settings; bed: Bed | null } {
  if (!profile) return { values: new Map(), bed: null };
  const { path, bytes, format } = profile;
  const values = profileValues(bytes, path, format, warnings);
  const key = values.has("printable_area") ? "printable_area" : "bed_shape";
  const bed = bedShape(values.get(key));
  if (!bed && values.has(key)) warnings.push({ kind: "settings", path, key });
  return { values, bed };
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

// Sum signed triangle areas relative to the first point. A diagonal line can have a nonempty bounding box.
function hasArea([origin, ...remaining]: Bed) {
  if (!origin) return false;
  const [x, y] = origin;
  let previous = origin;
  let area = 0;
  for (const point of remaining) {
    area += (previous[0] - x) * (point[1] - y) - (point[0] - x) * (previous[1] - y);
    previous = point;
  }
  return area !== 0;
}

function bedShape(value: Setting | readonly Setting[] | undefined): Bed | null {
  const list = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(list) || list.length < 3 || list.length > MAX_BED_POINTS) return null;
  const points: Point[] = [];
  for (const item of list) {
    const xy = point(item);
    if (!xy) return null;
    points.push(xy);
  }
  return hasArea(points) ? points : null;
}
