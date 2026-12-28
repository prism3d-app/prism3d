import { ArchiveError } from "@prism3d/shared/archive";
import { type QualifiedTag, xmlReader } from "@prism3d/shared/model-xml";
import type { BuildItem } from "@prism3d/shared/three-mf";
import type { Model, Warning } from "./settings";

type Fields = Map<string, string>;
interface Membership {
  readonly plate: Fields;
  readonly instances: Fields[];
}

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
const MAX_FIELDS = 64 * 1024;

function field(tag: QualifiedTag, fields: Fields, path: string) {
  const key = tag.attributes["key"]?.value;
  const value = tag.attributes["value"]?.value;
  if (!key || value === undefined || fields.has(key)) throw new ArchiveError("damaged", path);
  fields.set(key, value);
}

function memberships(path: string) {
  const list: Membership[] = [];
  let current: Membership | null = null;
  let instance: Fields | null = null;
  let fields = MAX_FIELDS;
  let instances = MAX_INSTANCES;

  function record(tag: QualifiedTag, target: Fields) {
    if (--fields < 0) throw new ArchiveError("too-large", path);
    field(tag, target, path);
  }

  function entry(tag: QualifiedTag, depth: number, membership: Membership) {
    if (depth === 3 && tag.name === "model_instance") {
      if (--instances < 0) throw new ArchiveError("too-large", path);
      instance = new Map();
      membership.instances.push(instance);
    }
    if (tag.name !== "metadata") return;
    if (depth === 3) record(tag, membership.plate);
    if (depth === 4 && instance) record(tag, instance);
  }

  const reader = xmlReader(path, {
    open(tag, depth) {
      if (depth === 1 && tag.name !== "config") throw new ArchiveError("damaged", path);
      if (depth === 2 && tag.name === "plate") {
        if (list.length === MAX_PLATES) throw new ArchiveError("too-large", path);
        current = { plate: new Map(), instances: [] };
        list.push(current);
      } else if (current) entry(tag, depth, current);
    },
    close(name) {
      if (name === "model_instance") instance = null;
      if (name === "plate") current = null;
    },
    // Metadata outside plate membership is interpreted separately.
    text() {},
  });
  return { reader, list };
}

function index(items: readonly BuildItem[]) {
  const byObject = new Map<number, BuildItem[]>();
  for (const item of items) {
    const copies = byObject.get(item.id) ?? [];
    copies.push(item);
    byObject.set(item.id, copies);
  }
  return byObject;
}

function id(value: string | undefined) {
  if (!value || !/^\d{1,10}$/.test(value)) return -1;
  return Number(value);
}

/** `instance_id` counts occurrences of one object from zero, not items in the entire build. */
function assign(model: Model, list: readonly Membership[], path: string) {
  const copies = index(model.items);
  const seen = new Set<number>();
  const plates = new Map<number, Assignment>();
  for (const { plate, instances } of list) {
    const number = id(plate.get("plater_id"));
    if (number < 1 || plates.has(number)) throw new ArchiveError("damaged", path);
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
  const part = model.metadata.get("metadata/model_settings.config");
  if (!part) return null;
  const { reader, list } = memberships(part.path);
  try {
    reader.write(part.bytes);
    reader.end();
    if (!list.length) return null;
    return assign(model, list, part.path);
  } catch (error) {
    if (!(error instanceof ArchiveError) || error.reason !== "damaged") throw error;
    warnings.push({ kind: "settings", path: part.path, key: null });
    return null;
  }
}
