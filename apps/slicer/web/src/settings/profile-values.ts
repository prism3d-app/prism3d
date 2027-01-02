import { isList, isRecord } from "@prism3d/shared/cad/shape";
import type { Setting } from "../import/settings";
import type { PhysicalTargetSelection } from "../physical-target/selection";
import { matchingBase, selectedNozzle } from "../profiles/generic";
import type { PrintSetup } from "../profiles/snapshot";
import { draftFields, isDraftValues } from "./draft-fields";
import type { Binding } from "./intent";

function forFlow(entry: unknown, flow: string | null) {
  if (!isRecord(entry) || entry["mode"] !== "indexed") return entry;
  const entries = entry["entries"];
  if (!flow || entry["axis"] !== "variant" || !isList(entries)) return;
  return entries.find((item) => isRecord(item) && item["tool"] === 1 && item["variant"] === flow);
}

function explicit(value: unknown, unit: unknown, binding: Binding) {
  if (unit !== binding.unit) return;
  if (typeof value === "string") return value.charAt(0).toUpperCase() + value.slice(1).replaceAll("-", " ");
  return typeof value === "number" || typeof value === "boolean" ? value : undefined;
}

function scalar(binding: Binding, entry: unknown): Setting | undefined {
  if (!isRecord(entry)) return;
  const { mode, value, basis, unit } = entry;
  if (mode === "automatic") return binding.automatic;
  if (binding.relativeTo)
    return mode === "relative" && basis === binding.relativeTo && typeof value === "number" ? value : undefined;
  if (mode === "explicit") return explicit(value, unit, binding);
  return undefined;
}

/** Never guess a variant, coerce an automatic value to zero, or make a partial profile editable. */
export function profileValues(target: PhysicalTargetSelection | null, setup: PrintSetup | undefined) {
  const base = matchingBase(target, setup);
  if (!base) return;
  const flow = selectedNozzle(target)?.flow ?? null;
  const defaults: Record<string, Setting> = {};
  for (const field of draftFields) {
    if (!field.binding) return;
    const { meaning, role, key } = field.binding;
    const value = scalar(field.binding, forFlow(base.process.settings[`${meaning}.${role}`], flow));
    if (value === undefined) return;
    defaults[key] = value;
  }
  if (!isDraftValues(defaults)) return;
  const leaf = base.process.chain.at(-1)?.path.split("/").at(-1);
  const name = leaf?.split(" @")[0]?.replace("mm", " mm");
  return { base, name, defaults };
}
