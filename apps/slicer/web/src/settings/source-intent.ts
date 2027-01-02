import type { ForeignRow, ForeignSettings } from "../import/foreign";
import type { Setting } from "../import/settings";
import { isPartKey } from "../open/draft-parts";
import type { Overrides } from "../open/plate-input";
import type { ProfileOffer } from "../profiles/offers";
import { draftFields } from "./draft-fields";
import { accepts, decode, describeFields, type Field, type IntentValue } from "./intent";

export interface ScopedIntent {
  readonly source: "file" | "draft" | "native";
  readonly scope: "global" | "plate" | "part" | "region";
  readonly id?: string;
  readonly name?: string;
  readonly key: string;
  readonly original: Setting;
  readonly meaning?: string;
  readonly role?: string;
  readonly value?: IntentValue;
}

function numeric(original: Setting) {
  if (typeof original === "number") return original;
  if (typeof original !== "string" || !/^\d+(?:\.\d+)?$/.test(original)) return;
  const value = Number(original);
  return Number.isFinite(value) ? value : undefined;
}

function quantity(raw: Setting, unit: string) {
  const value = unit === "mm" && typeof raw === "string" ? numeric(raw.replace(/ ?mm$/, "")) : numeric(raw);
  if (value === undefined || (unit === "count" && !Number.isSafeInteger(value))) return;
  return { mode: "explicit", value, unit } as const;
}

function width(key: string, raw: Setting): IntentValue | undefined {
  if (typeof raw !== "string" || !raw.endsWith("%")) return quantity(raw, "mm");
  const value = numeric(raw.slice(0, -1));
  if (value === undefined) return;
  const basis = key === "outer_wall_line_width" ? "nozzle-diameter" : "layer-height";
  return { mode: "relative", value, basis };
}

/** Reviewed file vocabulary, independent of the untrusted Application label and of native key spelling. */
function meaning(key: string, raw: Setting) {
  switch (key) {
    case "wall_loops":
    case "perimeters":
      return { meaning: "wall-loops", role: "shell", value: quantity(raw, "count") };
    case "outer_wall_line_width":
    case "external_perimeter_extrusion_width":
      return { meaning: "line-width", role: "outer-wall", value: width(key, raw) };
    case "layer_height":
      return { meaning: "layer-height", role: "regular", value: quantity(raw, "mm") };
    case "top_shell_layers":
    case "top_solid_layers":
      return { meaning: "solid-layers", role: "top", value: quantity(raw, "count") };
    case "bottom_shell_layers":
    case "bottom_solid_layers":
      return { meaning: "solid-layers", role: "bottom", value: quantity(raw, "count") };
    case "sparse_infill_density":
    case "fill_density": {
      const density = typeof raw === "string" ? raw.replace(/%$/, "") : raw;
      return { meaning: "density", role: "sparse", value: quantity(density, "percent") };
    }
    case "scarf_joint_seam":
    case "seam_position":
      return {
        meaning: "seam",
        role: key === "scarf_joint_seam" ? "joint" : "position",
        value: { mode: "explicit", value: raw, unit: null } as const,
      };
    default:
      return undefined;
  }
}

function scope(id: string | undefined, plate: boolean): ScopedIntent["scope"] {
  if (!id) return plate ? "plate" : "global";
  return id.includes(".p") ? "region" : "part";
}

function fromFile({ key, value, id, name, plate }: ForeignRow): ScopedIntent {
  const parsed = meaning(key, value);
  return {
    source: "file",
    scope: scope(id, plate !== undefined),
    key,
    original: value,
    ...(id && { id }),
    ...(name && { name }),
    ...(parsed?.value && { ...parsed, value: parsed.value }),
  };
}

export function foreignIntents(source: ForeignSettings, plate: number) {
  return source.rows.filter((row) => row.plate === undefined || row.plate === plate).map(fromFile);
}

function boundField(fields: readonly Field[], key: string) {
  const matches = fields.filter(({ rule }) => rule.scope === "process" && rule.key === key);
  const [field] = matches;
  if (matches.length !== 1 || !field?.binding) return;
  const { meaning, role } = field.binding;
  if (fields.some((other) => other !== field && other.binding?.meaning === meaning && other.binding.role === role))
    return;
  return field;
}

function boundValues(
  source: "draft" | "native",
  fields: readonly Field[],
  values: Overrides["process"],
  plate: boolean,
  id?: string,
) {
  return Object.entries(values).map(([key, original]): ScopedIntent => {
    const at = { source, scope: scope(id, plate), key, original, ...(id && { id }) };
    const field = boundField(fields, key);
    if (!field?.binding) return at;
    const { meaning, role, local } = field.binding;
    if (id && !(source === "draft" ? isPartKey(key) : local)) return at;
    if (!accepts(field.rule, original)) return { ...at, meaning, role };
    return { ...at, meaning, role, value: decode(field, original) };
  });
}

export function draftIntents(
  global: Overrides["process"],
  plate: Overrides["process"],
  local: Overrides["local"] = {},
) {
  return [
    ...boundValues("draft", draftFields, global, false),
    ...boundValues("draft", draftFields, plate, true),
    ...Object.entries(local).flatMap(([id, values]) => boundValues("draft", draftFields, values, true, id)),
  ];
}

/** Never turn inherited values into overrides, or copy a machine/filament instruction as process intent. */
export function nativeIntents(offer: ProfileOffer | undefined, global: Overrides["process"], overrides: Overrides) {
  const fields = describeFields(offer?.rules ?? [], offer?.fields ?? []);
  return [
    ...boundValues("native", fields, global, false),
    ...boundValues("native", fields, overrides.process, true),
    ...Object.entries(overrides.local).flatMap(([id, values]) => boundValues("native", fields, values, true, id)),
  ];
}
