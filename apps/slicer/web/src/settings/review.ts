import { isList, isRecord } from "@prism3d/shared/cad/shape";
import type { PreparedRequest, Setting } from "@prism3d/slicer-sdk/protocol";
import type { EditorPlateId } from "../open/editor-document";
import type { Overrides } from "../open/plate-input";
import {
  accepts,
  decode,
  describeFields,
  encode,
  type Field,
  matches,
  type ReviewedBindings,
  type SettingQuery,
  type Site,
} from "./intent";

type Validated = Extract<PreparedRequest, { op: "validate" }>;
type Values = Overrides["process"];
type Source = "profile" | "global" | "plate" | "machine" | "filament" | "object" | "part";

interface Level {
  readonly source: Source;
  readonly values: Values;
}

function identified(value: unknown): value is Readonly<Record<string, unknown>> & { readonly id: string } {
  return isRecord(value) && typeof value["id"] === "string";
}

/** Only for a validated SDK snapshot. Never infer a parent from the spelling of a part ID. */
export function localTargets(plate: unknown) {
  const parents = new Map<string, string | null>();
  if (!isRecord(plate) || !isList(plate["objects"])) return parents;
  for (const object of plate["objects"]) {
    if (!identified(object) || !isList(object["parts"])) continue;
    parents.set(object.id, null);
    for (const part of object["parts"]) {
      if (identified(part)) parents.set(part.id, object.id);
    }
  }
  return parents;
}

interface Context {
  readonly settings: Validated["settings"];
  readonly overrides: Overrides;
  readonly targets: ReadonlyMap<string, string | null>;
  readonly plateEdits: Values;
  readonly local: boolean;
}

function levels(context: Context, site: Site): Level[] | undefined {
  const { settings, overrides } = context;
  if (site.scope === "machine") {
    return [
      { source: "machine", values: overrides.machine },
      { source: "profile", values: settings.machine },
    ];
  }
  if (site.scope === "filament") {
    const values = settings.filaments[site.slot];
    const edits = overrides.filaments[site.slot];
    if (!Number.isSafeInteger(site.slot) || !values || !edits) return;
    return [
      { source: "filament", values: edits },
      { source: "profile", values },
    ];
  }
  return processLevels(context, site);
}

function processLevels({ settings, overrides, plateEdits, targets }: Context, site: Site) {
  const result: Level[] = [];
  if (site.scope === "local") {
    const parent = targets.get(site.id);
    if (parent === undefined) return;
    if (parent !== null) result.push({ source: "part", values: settings.local[site.id] ?? {} });
    result.push({ source: "object", values: settings.local[parent ?? site.id] ?? {} });
  }
  result.push(
    { source: "plate", values: plateEdits },
    { source: "global", values: overrides.process },
    { source: "profile", values: settings.process },
  );
  return result;
}

function lookup(chain: readonly Level[], key: string) {
  for (const { source, values } of chain) {
    if (Object.hasOwn(values, key)) return { source, value: values[key] };
  }
  return undefined;
}

export function rejectSetting(
  query: SettingQuery,
  reason: "unsupported" | "scope" | "mode" | "invalid" | "dependency" | "stale",
) {
  return { status: "refused", reason, site: query.site, field: query.field } as const;
}

function resolveField(context: Context, fields: readonly Field[], query: SettingQuery) {
  const candidates = fields.filter((field) => matches(field, query));
  const [field] = candidates;
  if (!field || candidates.length !== 1) return rejectSetting(query, "unsupported");
  if (query.site.scope === "local" && (!context.local || field.binding?.local !== true))
    return rejectSetting(query, "scope");
  const chain = levels(context, query.site);
  if (!chain) return rejectSetting(query, "scope");
  return resolveValue(chain, field, query);
}

export function resolveValue(chain: readonly Level[], field: Field, query: SettingQuery) {
  const { key, requires } = field.rule;
  if (requires && lookup(chain, requires.key)?.value !== requires.equals) {
    return { ...rejectSetting(query, "dependency"), requires };
  }
  const resolved = lookup(chain, key);
  const effective =
    resolved?.value === undefined ? null : { source: resolved.source, value: decode(field, resolved.value) };
  const ready = { status: "ready", site: query.site, field, effective } as const;
  if (!query.proposed) return { ...ready, proposed: null };
  const value = encode(field, query.proposed);
  if (value === undefined) return rejectSetting(query, "mode");
  if (!accepts(field.rule, value)) return rejectSetting(query, "invalid");
  return { ...ready, proposed: { key, value } };
}

function localTarget({ local, targets, settings }: Context, id: string) {
  if (!local) return { status: "refused", reason: "localSettings" } as const;
  const parent = targets.get(id);
  if (parent === undefined) return { status: "refused", reason: "scope" } as const;
  // A shared plain-input object override is neither a body override nor a plate value.
  // Don't promise a reset to the plate, or flatten two levels into one when saving.
  if (parent !== null && Object.hasOwn(settings.local, parent))
    return { status: "refused", reason: "source-settings" } as const;
  const regionKeys = new Set<string>();
  for (const [child, values] of Object.entries(settings.local)) {
    if (targets.get(child) === id) for (const key of Object.keys(values)) regionKeys.add(key);
  }
  return { status: "ready", hasRegionOverride: (key: string) => regionKeys.has(key) } as const;
}

export function browserReview(
  plate: EditorPlateId,
  context: Context,
  rules: readonly Setting[],
  bindings: ReviewedBindings["fields"],
  current: () => boolean,
) {
  const fields = describeFields(rules, bindings);
  return {
    status: "ready",
    location: "browser",
    plate,
    fields: structuredClone(fields),
    current,
    localTarget: (id: string) => localTarget(context, id),
    resolve(query: SettingQuery) {
      return current() ? structuredClone(resolveField(context, fields, query)) : rejectSetting(query, "stale");
    },
  } as const;
}
