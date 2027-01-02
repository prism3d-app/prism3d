import { isRecord, isText, oneOf, readShape } from "@prism3d/shared/cad/shape";
import type { Setting } from "../import/settings";

/** App-side editing data. Only the public SDK can validate native settings against pinned profiles. */
export interface PlateEdits {
  readonly materials: readonly number[];
  readonly layerHeights: readonly { readonly z: number; readonly height: number }[];
}

type Values = Readonly<Record<string, Setting>>;
export interface Overrides {
  readonly distributionId: string;
  readonly machine: Values;
  readonly process: Values;
  readonly filaments: readonly Values[];
  readonly local: Readonly<Record<string, Values>>;
}

export interface SettingKey {
  readonly scope: "machine" | "process" | "filament";
  readonly key: string;
}

// Check only declared keys and scopes; let SDK validation decide types, ranges and dependencies.
export function unsupportedSetting(overrides: Overrides, settings: readonly SettingKey[]) {
  const allowed = new Set(settings.map(({ scope, key }) => `${scope}.${key}`));
  const unknown = (scope: string, values: Values) =>
    Object.keys(values).find((name) => !allowed.has(`${scope}.${name}`));
  for (const scope of ["machine", "process"] as const) {
    const name = unknown(scope, overrides[scope]);
    if (name !== undefined) return `${scope}.${name}`;
  }
  for (const [slot, values] of overrides.filaments.entries()) {
    const name = unknown("filament", values);
    if (name !== undefined) return `filaments.${slot}.${name}`;
  }
  for (const [id, values] of Object.entries(overrides.local)) {
    const name = unknown("process", values);
    if (name !== undefined) return `${id}.${name}`;
  }
  return undefined;
}

const features = ["modifier", "negative", "paint", "layerHeights", "multiMaterial", "localSettings"] as const;
type Feature = (typeof features)[number];
const feature = oneOf(...features);
const issues = [
  "unavailable",
  "too-large",
  "layout",
  "geometry",
  "material",
  "face-attribute",
  "volume",
  "outside-volume",
  "source-settings",
  ...features,
] as const;
const issue = oneOf(...issues);
export type Issue = (typeof issues)[number];

// Protocol 1 bounds the entire JSON control message. The SDK checks it again with the selection and recipe.
export const CONTROL_BYTES = 1024 * 1024;
// Never allocate more than one unindexed copy of the importer's two million distinct triangles.
export const MESH_BYTES = 2_000_000 * 36;

const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const limits = {
  features: (list: unknown): list is readonly Feature[] => Array.isArray(list) && list.every(feature),
  tools: positive,
  maxInputBytes: positive,
};
export interface Limits {
  readonly features: readonly Feature[];
  readonly tools: number;
  readonly maxInputBytes: number;
}

export interface Projection {
  readonly limits: Limits;
  readonly edits: PlateEdits;
  readonly local: readonly string[];
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function layers(rows: unknown) {
  if (!Array.isArray(rows)) return false;
  let previous = -1;
  for (const row of rows) {
    const parsed = readShape(row, { z: finite, height: finite });
    if (!parsed.ok) return false;
    const { z, height } = parsed.value;
    if (z < 0 || z <= previous || height <= 0) return false;
    previous = z;
  }
  return true;
}

export function validEdits(value: unknown): value is PlateEdits {
  if (!isRecord(value) || Object.keys(value).length !== 2) return false;
  const { materials, layerHeights } = value;
  return (
    Array.isArray(materials) &&
    materials.length > 0 &&
    materials.length <= 256 &&
    Array.from(materials).every((tool: unknown) => Number.isSafeInteger(tool) && Number(tool) >= 0) &&
    layers(layerHeights)
  );
}

export function projection(value: unknown): Projection | undefined {
  if (!isRecord(value)) return;
  const { edits, local } = value;
  const caps = readShape(value["limits"], limits);
  if (!caps.ok || !validEdits(edits) || !Array.isArray(local) || !local.every(isText)) return;
  return { limits: caps.value, edits, local };
}

export interface Input {
  /** Immutable JSON, not a worker-owned scene. Decode only into the SDK validation request. */
  readonly plate: string;
  readonly meshes: ReadonlyMap<string, Uint8Array>;
}

function meshIssue(meshes: ReadonlyMap<unknown, unknown>): Issue | undefined {
  let remaining = MESH_BYTES;
  for (const [name, data] of meshes) {
    if (!isText(name) || !(data instanceof Uint8Array) || !data.byteLength || data.byteLength % 36) return "geometry";
    remaining -= data.byteLength;
    if (remaining < 0) return "too-large";
  }
  return undefined;
}

export function inputAnswer(value: unknown): Input | Issue {
  if (issue(value)) return value;
  if (!isRecord(value)) return "unavailable";
  const { plate, meshes } = value;
  if (!isText(plate) || plate.length > CONTROL_BYTES || !(meshes instanceof Map) || !meshes.size) return "unavailable";
  return meshIssue(meshes) ?? { plate, meshes };
}
