import type { BrowserSelection } from "@prism3d/shared/runtime";
import type { Setting } from "@prism3d/slicer-sdk/protocol";
import type { Setting as Scalar } from "../import/settings";

/** A semantic field is portable only through a reviewed binding for the exact selection. */
interface Meaning {
  readonly meaning: string;
  readonly role: string;
}

type Basis = "nozzle-diameter" | "layer-height";

export interface Binding extends Meaning {
  readonly scope: Setting["scope"];
  readonly key: string;
  readonly unit: string | null;
  readonly local?: true;
  /** A scalar sentinel is automatic only if the selected adapter explicitly says so. */
  readonly automatic?: Scalar;
  readonly relativeTo?: Basis;
}

export interface ReviewedBindings {
  readonly selection: BrowserSelection;
  readonly fields: readonly Binding[];
}

export type Site =
  | { readonly scope: "machine" | "process" }
  | { readonly scope: "filament"; readonly slot: number }
  | { readonly scope: "local"; readonly id: string };

export type IntentValue =
  | { readonly mode: "automatic" }
  | { readonly mode: "explicit"; readonly value: Scalar; readonly unit: string | null }
  | { readonly mode: "relative"; readonly value: number; readonly basis: Basis };

export interface SettingQuery {
  readonly site: Site;
  readonly field: Meaning | { readonly native: string };
  readonly proposed?: IntentValue;
}

export interface Field {
  readonly rule: Setting;
  readonly binding: Binding | null;
}

export function accepts(rule: Setting, value: Scalar) {
  switch (rule.type) {
    case "boolean":
      return typeof value === "boolean";
    case "choice":
      return typeof value === "string" && rule.choices.includes(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value) && value >= rule.min && value <= rule.max;
    default: {
      const unexpected: never = rule;
      throw new Error(`Unexpected setting type: ${unexpected}`);
    }
  }
}

function unit(rule: Setting) {
  return rule.type === "number" ? rule.unit : null;
}

export function describeFields(rules: readonly Setting[], bindings: readonly Binding[]): readonly Field[] {
  return rules.map((rule) => {
    const matches = bindings.filter((entry) => entry.scope === rule.scope && entry.key === rule.key);
    const [entry] = matches;
    const binding = matches.length === 1 && entry && validBinding(entry, rule) ? entry : null;
    return { rule, binding };
  });
}

function validBinding(binding: Binding, rule: Setting) {
  if (binding.unit !== unit(rule)) return false;
  if ((binding.relativeTo !== undefined) !== (binding.unit === "%")) return false;
  return binding.automatic === undefined || accepts(rule, binding.automatic);
}

export function matches({ rule, binding }: Field, { site, field }: SettingQuery) {
  if (rule.scope !== (site.scope === "local" ? "process" : site.scope)) return false;
  if ("native" in field) return rule.key === field.native;
  return binding?.meaning === field.meaning && binding.role === field.role;
}

export function decode({ rule, binding }: Field, value: Scalar): IntentValue {
  if (binding?.automatic === value) return { mode: "automatic" };
  if (binding?.relativeTo && typeof value === "number") {
    return { mode: "relative", value, basis: binding.relativeTo };
  }
  return { mode: "explicit", value, unit: unit(rule) };
}

export function encode({ rule, binding }: Field, proposed: IntentValue) {
  if (proposed.mode === "automatic") return binding?.automatic;
  if (proposed.value === binding?.automatic) return;
  if (proposed.mode === "relative") {
    return proposed.basis === binding?.relativeTo ? proposed.value : undefined;
  }
  if (!binding?.relativeTo && unit(rule) === proposed.unit) return proposed.value;
  return undefined;
}
