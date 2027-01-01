import { objectId, volumeId } from "../open/part-plan";
import { displayName, processKey, purgeMatrix, scalar } from "./foreign-values";
import type { Project } from "./plates";
import { projectParts, type Setting, type Settings } from "./settings";
import type { ObjectSettings } from "./volumes";

/** Inert source values, not validated overrides. IDs use the original build and retained face indices. */
export interface ForeignRow {
  readonly key: string;
  readonly value: Setting;
  readonly plate?: number;
  readonly id?: string;
  readonly name?: string;
}

export interface ForeignSettings {
  readonly rows: readonly ForeignRow[];
  readonly truncated: boolean;
  /** Flat source order only. There is no tool assignment or route in this projection. */
  readonly purge?: readonly number[];
}

// The first worker reply is not paged. Budget the entire encoded table including repeated labels and IDs.
const MAX_ROWS = 1024;
const MAX_BYTES = 64 * 1024;
const MAX_KEY_LENGTH = 64;
const MAX_VALUE_LENGTH = 128;
const MAX_LABEL_LENGTH = 96;
// Also cap visits to empty spans and filtered fields: copies can share a large table with no useful rows.
const MAX_VISITS = 128 * 1024;
const encoder = new TextEncoder();
const empty: Settings = new Map();

interface Source {
  readonly settings: Settings;
  readonly plate?: number;
  readonly id?: string;
  readonly name?: string | null;
}

function* partSources(object: ObjectSettings, plate: number, index: number): Generator<Source> {
  yield { settings: object.settings, plate, id: objectId(index), name: object.name };
  for (const volume of object.volumes) {
    yield {
      // Charge a visit but never bind a collapsed span at the next retained span's address.
      settings: volume.count ? volume.settings : empty,
      plate,
      id: volumeId(index, volume.part, volume.first),
      name: volume.name,
    };
  }
}

function* sources(project: Project): Generator<Source> {
  yield { settings: project.settings };
  for (const { number: plate, items, settings } of project.plates) {
    yield { settings, plate };
    for (const { id, index } of items) {
      const object = project.objects.get(id);
      if (object) yield* partSources(object, plate, index);
    }
  }
}

// A rejected profile or over-limit field is already absent from the reader's map. Don't present it as complete.
function rejectedProfile(project: Project) {
  if (!project.warnings.some((warning) => warning.kind === "settings")) return false;
  const { profile } = projectParts(project.source, []);
  return project.warnings.some(
    (warning) =>
      warning.kind === "settings" &&
      warning.path === profile?.path &&
      (warning.key === null || processKey(warning.key) || warning.key.endsWith("_volumes_matrix")),
  );
}

function oversized(key: string, value: Setting | readonly Setting[]) {
  if (key.length > MAX_KEY_LENGTH) return true;
  return processKey(key) && typeof value === "string" && value.length > MAX_VALUE_LENGTH;
}

// Never shorten source values into different, potentially valid settings.
function* sourceRows({ settings, name, ...address }: Source): Generator<ForeignRow | "truncated"> {
  for (const [key, value] of settings) {
    if (oversized(key, value)) {
      yield "truncated";
      continue;
    }
    if (!processKey(key) || !scalar(value)) continue;
    if (name && name.length > MAX_LABEL_LENGTH) {
      yield "truncated";
      name = null;
    }
    yield { ...address, ...displayName(name), key, value };
  }
}

function* candidates(project: Project): Generator<ForeignRow | "truncated"> {
  let visits = MAX_VISITS;
  for (const source of sources(project)) {
    visits -= 1 + source.settings.size;
    if (visits < 0) {
      yield "truncated";
      return;
    }
    yield* sourceRows(source);
  }
}

function collect(project: Project, purge?: readonly number[]) {
  const rows: ForeignRow[] = [];
  let truncated = false;
  const table = { rows, ...(purge && { purge }) };
  let remaining = MAX_BYTES - encoder.encode(JSON.stringify({ ...table, truncated: false })).length;
  for (const row of candidates(project)) {
    if (row === "truncated") {
      truncated = true;
      continue;
    }
    remaining -= encoder.encode(JSON.stringify(row)).length + 1;
    if (remaining < 0 || rows.length === MAX_ROWS) return { ...table, truncated: true };
    rows.push(row);
  }
  return { ...table, truncated };
}

/** Keep raw metadata in the worker. Do not infer a profile or units from the application name. */
export function foreignSettings(project: Project): ForeignSettings | undefined {
  const matrix = purgeMatrix(project.settings);
  const table = collect(project, matrix === "too-large" ? undefined : matrix);
  if (matrix === "too-large" || rejectedProfile(project)) return { ...table, truncated: true };
  if (table.rows.length || table.purge || table.truncated) return table;
  return undefined;
}
