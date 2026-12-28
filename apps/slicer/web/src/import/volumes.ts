import type { QualifiedTag } from "@prism3d/shared/model-xml";
import type { BuildItem, PlacedPart } from "@prism3d/shared/three-mf";
import type { Warning } from "./settings";

type Fields = Map<string, string>;
type Role = "model" | "negative" | "modifier" | "blocker" | "enforcer" | "unsupported";

/** Index into BuildItem.parts, then a zero-based span of retained triangles, not vertex indices. */
export interface Volume {
  readonly role: Role;
  readonly name: string | null;
  readonly settings: ReadonlyMap<string, string>;
  readonly part: number;
  readonly first: number;
  readonly count: number;
}
export interface ObjectSettings {
  readonly name: string | null;
  readonly settings: ReadonlyMap<string, string>;
  readonly volumes: readonly Volume[];
}

const kinds = new Map<string, Role>([
  ["normal_part", "model"],
  ["ModelPart", "model"],
  ["negative_part", "negative"],
  ["NegativeVolume", "negative"],
  ["modifier_part", "modifier"],
  ["ParameterModifier", "modifier"],
  ["support_blocker", "blocker"],
  ["SupportBlocker", "blocker"],
  ["support_enforcer", "enforcer"],
  ["SupportEnforcer", "enforcer"],
]);

interface Part {
  readonly id: number;
  readonly fields: Fields;
  readonly subtype: string | null;
}

interface Range {
  readonly fields: Fields;
  readonly first: number;
  readonly last: number;
}

type Region = Part | Range;

export interface ObjectRecord {
  invalid: boolean;
  readonly fields: Fields;
  readonly parts: Part[];
  readonly ranges: Range[];
}

export function id(value: string | undefined) {
  if (!value || !/^\d{1,10}$/.test(value)) return -1;
  return Number(value);
}

export function addRegion(record: ObjectRecord, tag: QualifiedTag) {
  const fields: Fields = new Map();
  if (tag.name === "part") {
    const part = id(tag.attributes["id"]?.value);
    record.parts.push({ id: part, fields, subtype: tag.attributes["subtype"]?.value ?? null });
  } else {
    const first = id(tag.attributes["firstid"]?.value);
    const last = id(tag.attributes["lastid"]?.value);
    record.ranges.push({ fields, first, last });
  }
  return fields;
}

function role(region: Region | undefined): Role {
  if (!region) return "model";
  const kind = "subtype" in region ? region.subtype : region.fields.get("volume_type");
  if (kind) return kinds.get(kind) ?? "unsupported";
  return region.fields.get("modifier") === "1" ? "modifier" : "model";
}

function volume(part: number, first: number, count: number, region?: Region): Volume {
  const settings = region?.fields ?? new Map<string, string>();
  return { part, first, count, role: role(region), name: settings.get("name")?.trim() || null, settings };
}

// Many different object IDs can refer to one mesh. Don't scan its entire skipped list again for each ID.
function retainedBefore(skipped: Uint32Array, end: number) {
  let lo = 0;
  let hi = skipped.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((skipped[mid] ?? Infinity) < end) lo = mid + 1;
    else hi = mid;
  }
  return end - lo;
}

function ranges(part: PlacedPart, input: Range[]) {
  const { triangles, skippedFaces } = part.mesh;
  const total = triangles.length / 3 + skippedFaces.length;
  const output: Volume[] = [];
  let next = 0;
  let first = 0;
  for (const range of input.sort((a, b) => a.first - b.first)) {
    if (range.first !== next || range.last < next || range.last >= total) return null;
    next = range.last + 1;
    const end = retainedBefore(skippedFaces, next);
    if (first === end) return null;
    output.push(volume(0, first, end - first, range));
    first = end;
  }
  return next === total ? output : null;
}

// ShareMesh writes one record per component, even when several components reuse a mesh.
// Only a complete ordered match can disambiguate repeated IDs, including IDs local to different documents.
function byPart(components: readonly PlacedPart[], records: readonly Part[]) {
  if (records.length === components.length && records.every((record, i) => record.id === components[i]?.id)) {
    return components.map((part, i) => volume(i, 0, part.mesh.triangles.length / 3, records[i]));
  }
  const indices = new Map<number, number | null>();
  for (const [i, { id }] of components.entries()) indices.set(id, indices.has(id) ? null : i);
  const matches = new Map<number, Part>();
  for (const record of records) {
    const index = indices.get(record.id);
    if (typeof index !== "number") return null;
    indices.delete(record.id);
    matches.set(index, record);
  }
  return components.map((part, i) => volume(i, 0, part.mesh.triangles.length / 3, matches.get(i)));
}

function regions(item: BuildItem, record: ObjectRecord) {
  if (record.invalid) return null;
  if (!record.ranges.length) return byPart(item.parts, record.parts);
  const [part] = item.parts;
  if (!part || item.parts.length !== 1 || record.parts.length) return null;
  return ranges(part, record.ranges);
}

function objectSettings(item: BuildItem, record: ObjectRecord): ObjectSettings {
  const settings = record.invalid ? new Map<string, string>() : record.fields;
  const volumes =
    regions(item, record) ??
    item.parts.map(
      (part, index): Volume => ({
        ...volume(index, 0, part.mesh.triangles.length / 3),
        role: "unsupported",
      }),
    );
  return { name: settings.get("name")?.trim() || item.name, settings, volumes };
}

/** Objects and repeated copies within the same project share one table of settings. */
export function objects(records: ReadonlyMap<number, ObjectRecord>, items: readonly BuildItem[], warnings: Warning[]) {
  const byId = new Map(items.map((item) => [item.id, item]));
  const result = new Map<number, ObjectSettings>();
  for (const [id, record] of records) {
    const item = byId.get(id);
    const details = item && objectSettings(item, record);
    if (!details || details.volumes.some((volume) => volume.role === "unsupported")) {
      warnings.push({ kind: "modifier", object: id > 0 ? id : null });
    }
    if (details) result.set(id, details);
  }
  return result;
}
