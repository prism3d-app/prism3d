import { ArchiveError } from "@prism3d/shared/archive";
import { type QualifiedTag, xmlReader } from "@prism3d/shared/model-xml";
import type { BuildItem } from "@prism3d/shared/three-mf";
import type { Model, Warning } from "./settings";
import { addRegion, id, type ObjectRecord, type ObjectSettings, objects } from "./volumes";

type Fields = Map<string, string>;
interface Membership {
  invalid: boolean;
  readonly fields: Fields;
  readonly instances: Fields[];
}
type Section = Membership | ObjectRecord;

export interface Assignment {
  readonly number: number;
  readonly name: string | null;
  readonly settings: ReadonlyMap<string, string>;
  readonly items: readonly BuildItem[];
}

// A plate list can describe many copies of the same mesh. Keep membership work linear and bounded
// even when metadata decodes to many more entries than there are objects.
const MAX_PLATES = 256;
const MAX_INSTANCES = 20_000;
// Two records per source definition, plus a region for every possible component.
const MAX_OBJECT_RECORDS = 40_000;
const MAX_FIELDS = 64 * 1024;

function field(tag: QualifiedTag, fields: Fields, section: Section) {
  const key = tag.attributes["key"]?.value;
  const value = tag.attributes["value"]?.value;
  // Bambu Studio writes a separate <metadata face_count="..."/> statistic, not a setting.
  if (!key && tag.attributes["face_count"]) return;
  if (!key || value === undefined || fields.has(key)) section.invalid = true;
  else fields.set(key, value);
}

function modelSettings(path: string) {
  const list: Membership[] = [];
  const records = new Map<number, ObjectRecord>();
  let section: Section | null = null;
  let child: Fields | null = null;
  let slots = MAX_OBJECT_RECORDS;
  let fields = MAX_FIELDS;
  let instances = MAX_INSTANCES;

  function begin(tag: QualifiedTag): Section | null {
    if (tag.name === "plate") {
      if (list.length === MAX_PLATES) throw new ArchiveError("too-large", path);
      const plate: Membership = { fields: new Map(), instances: [], invalid: false };
      list.push(plate);
      return plate;
    }
    if (tag.name !== "object") return null;
    if (--slots < 0) throw new ArchiveError("too-large", path);
    const number = id(tag.attributes["id"]?.value);
    const record: ObjectRecord = { fields: new Map(), parts: [], ranges: [], invalid: records.has(number) };
    records.set(number, record);
    return record;
  }

  function entry(tag: QualifiedTag, parent: Section) {
    if ("instances" in parent) {
      if (tag.name !== "model_instance") return null;
      if (--instances < 0) throw new ArchiveError("too-large", path);
      const instance: Fields = new Map();
      parent.instances.push(instance);
      return instance;
    }
    if (tag.name !== "part" && tag.name !== "volume") return null;
    if (--slots < 0) throw new ArchiveError("too-large", path);
    return addRegion(parent, tag);
  }

  function metadata(tag: QualifiedTag, depth: number, parent: Section) {
    if (--fields < 0) throw new ArchiveError("too-large", path);
    if (depth === 3) field(tag, parent.fields, parent);
    if (depth === 4 && child) field(tag, child, parent);
  }

  const reader = xmlReader(path, {
    open(tag, depth) {
      if (depth === 1 && tag.name !== "config") throw new ArchiveError("damaged", path);
      if (depth === 2) section = begin(tag);
      if (!section) return;
      if (depth === 3) child = entry(tag, section);
      if (tag.name === "metadata") metadata(tag, depth, section);
    },
    // Some producers include auxiliary text; settings are carried in attributes only.
    text() {},
  });
  return { reader, list, records };
}

// Both tables identify objects by number only. If that number spans documents neither table can bind it safely.
function index(items: readonly BuildItem[]) {
  const byObject = new Map<number, BuildItem[] | null>();
  for (const item of items) {
    const copies = byObject.get(item.id);
    if (copies === undefined) byObject.set(item.id, [item]);
    else if (copies?.[0]?.document === item.document) copies.push(item);
    else byObject.set(item.id, null);
  }
  return byObject;
}

/** `instance_id` counts occurrences of one object from zero, not items in the entire build. */
function assign(model: Model, list: readonly Membership[], path: string, copies: ReturnType<typeof index>) {
  const seen = new Set<number>();
  const plates = new Map<number, Assignment>();
  for (const { fields: plate, instances, invalid } of list) {
    const number = id(plate.get("plater_id"));
    if (invalid || number < 1 || plates.has(number)) throw new ArchiveError("damaged", path);
    const items = instances.map((fields) => {
      const item = copies.get(id(fields.get("object_id")))?.[id(fields.get("instance_id"))];
      if (!item || seen.has(item.index)) throw new ArchiveError("damaged", path);
      seen.add(item.index);
      return item;
    });
    plates.set(number, { number, name: plate.get("plater_name")?.trim() || null, settings: plate, items });
  }
  return {
    plates: [...plates.values()].sort((a, b) => a.number - b.number),
    missing: model.items.filter((item) => !seen.has(item.index)),
  };
}

export function assignments(model: Model, warnings: Warning[]) {
  let details = new Map<number, ObjectSettings>();
  const part =
    model.metadata.get("metadata/model_settings.config") ?? model.metadata.get("metadata/slic3r_pe_model.config");
  if (!part) return { listed: null, objects: details };
  const { reader, list, records } = modelSettings(part.path);
  try {
    reader.write(part.bytes);
    reader.end();
    const copies = index(model.items);
    details = objects(records, copies, warnings);
    const listed = list.length ? assign(model, list, part.path, copies) : null;
    return { listed, objects: details };
  } catch (error) {
    if (!(error instanceof ArchiveError) || error.reason !== "damaged") throw error;
    warnings.push({ kind: "settings", path: part.path, key: null });
    return { listed: null, objects: details };
  }
}
