import { isRecord } from "@prism3d/shared/cad/shape";
import type { Overrides } from "../open/plate-input";
import { accepts, type Field } from "./intent";

function quantity(key: string, meaning: string, role: string, unit: string, min: number, max: number): Field {
  return {
    rule: { scope: "process", key, type: "number", unit, min, max },
    binding: { scope: "process", key, meaning, role, unit },
  };
}

function choice(key: string, meaning: string, role: string, choices: readonly string[]): Field {
  return {
    rule: { scope: "process", key, type: "choice", choices },
    binding: { scope: "process", key, meaning, role, unit: null },
  };
}

// Reviewed editing vocabulary, not machine limits or a source of defaults.
export const draftFields: readonly Field[] = [
  quantity("height", "layer-height", "regular", "mm", 0.001, 10),
  quantity("firstHeight", "layer-height", "first", "mm", 0.001, 10),
  choice("seam", "seam", "position", ["Aligned", "Nearest", "Rear", "Random"]),
  quantity("walls", "wall-loops", "shell", "count", 0, 1000),
  quantity("top", "solid-layers", "top", "count", 0, 1000),
  quantity("bottom", "solid-layers", "bottom", "count", 0, 1000),
  quantity("density", "density", "sparse", "percent", 0, 100),
  choice("pattern", "pattern", "sparse", ["Rectilinear", "Grid", "Gyroid", "Cubic"]),
  {
    rule: { scope: "process", key: "overlap", type: "number", unit: "%", min: 0, max: 100 },
    binding: {
      scope: "process",
      key: "overlap",
      meaning: "overlap",
      role: "wall",
      unit: "%",
      relativeTo: "bambu-studio:wall-inset",
    },
  },
  quantity("outerSpeed", "speed", "outer-wall", "mm/s", 0.1, 10000),
  quantity("innerSpeed", "speed", "inner-wall", "mm/s", 0.1, 10000),
  quantity("travel", "speed", "travel", "mm/s", 0.1, 10000),
  {
    rule: { scope: "process", key: "support", type: "boolean" },
    binding: { scope: "process", key: "support", meaning: "supports", role: "mode", unit: null },
  },
  {
    rule: {
      scope: "process",
      key: "style",
      type: "choice",
      choices: ["Grid", "Snug", "Tree slim", "Tree strong", "Tree hybrid", "Tree organic", "Automatic"],
      requires: { key: "support", equals: true },
    },
    binding: { scope: "process", key: "style", meaning: "supports", role: "style", unit: null, automatic: "Automatic" },
  },
  {
    rule: {
      scope: "process",
      key: "brim",
      type: "choice",
      choices: ["None", "Outer", "Inner", "Outer and inner", "Automatic"],
    },
    binding: { scope: "process", key: "brim", meaning: "brim", role: "type", unit: null, automatic: "Automatic" },
  },
  quantity("width", "line-width", "outer-wall", "mm", 0.001, 10),
];

function allowed(key: string, entry: unknown) {
  const rule = draftFields.find((field) => field.rule.key === key)?.rule;
  if (!rule || (typeof entry !== "number" && typeof entry !== "boolean" && typeof entry !== "string")) return false;
  if (rule.type === "number" && rule.unit === "count" && !Number.isSafeInteger(entry)) return false;
  return accepts(rule, entry);
}

export function isDraftValues(value: unknown): value is Overrides["process"] {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Object.keys(value);
  if (keys.length > draftFields.length) return false;
  return keys.every((key) => allowed(key, value[key]));
}

export function draftDependenciesFit(global: Overrides["process"] = {}, plate?: Overrides["process"]) {
  const values = plate ? { ...global, ...plate } : global;
  return draftFields.every(
    ({ rule: { key, requires } }) =>
      !requires || !Object.hasOwn(values, key) || values[requires.key] === requires.equals,
  );
}

/** A pinned plate retains its old intent, but no longer inherits from the draft. */
export function validDraftScopes(
  global: Overrides["process"] | undefined,
  plates: readonly {
    readonly plan: { readonly selection: unknown } | null;
    readonly draftProcess?: Overrides["process"];
  }[],
) {
  return (
    draftDependenciesFit(global) &&
    plates.every(({ plan, draftProcess }) => plan?.selection || draftDependenciesFit(global, draftProcess))
  );
}
