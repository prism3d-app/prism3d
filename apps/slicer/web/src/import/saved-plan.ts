import { isGiven, isList, isRecord, readShape } from "@prism3d/shared/cad/shape";
import type { BrowserSelection } from "@prism3d/shared/runtime";
import { type Plan, selectionKey } from "../open/editor-plan";
import { type BoundOverrides, bindOverrides } from "../open/part-plan";
import { type Overrides, validEdits } from "../open/plate-input";
import type { Setting } from "./settings";

export type SavedPlan = Omit<Plan, "settings"> & {
  readonly settings: readonly (readonly [string, Overrides])[];
};

const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 4096;
const slots = (value: unknown): value is number =>
  Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 256;
const selectionShape = { distributionId: identifier, key: identifier, slots };

function selection(value: unknown): BrowserSelection | null | undefined {
  if (value === null) return null;
  const result = readShape(value, selectionShape);
  return result.ok ? result.value : undefined;
}

const scalar = (value: unknown): value is Setting =>
  typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
const values = (value: unknown): value is Overrides["process"] => isRecord(value) && Object.values(value).every(scalar);
const filaments = (value: unknown): value is Overrides["filaments"] =>
  Array.isArray(value) && value.length <= 256 && value.every(values);
const local = (value: unknown): value is Overrides["local"] => isRecord(value) && Object.values(value).every(values);
const overridesShape = { distributionId: identifier, machine: values, process: values, filaments, local };

function profile(key: string): BrowserSelection | undefined {
  try {
    const value: unknown = JSON.parse(key);
    if (!Array.isArray(value) || value.length !== 3) return;
    const [distributionId, keyPart, slotCount] = value;
    return identifier(distributionId) && identifier(keyPart) && slots(slotCount)
      ? { distributionId, key: keyPart, slots: slotCount }
      : undefined;
  } catch {
    return undefined;
  }
}

function readOverride(key: string, value: unknown) {
  const candidate = profile(key);
  const result = readShape(value, overridesShape);
  if (!candidate || !result.ok || selectionKey(candidate) !== key) return;
  if (candidate.distributionId !== result.value.distributionId || candidate.slots !== result.value.filaments.length)
    return;
  return result.value;
}

function readSettings(rows: readonly unknown[], plate: number, items: ReadonlySet<number>) {
  const settings = new Map<string, BoundOverrides>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" || settings.has(row[0])) return;
    const overrides = readOverride(row[0], row[1]);
    const bound = overrides && bindOverrides(overrides, plate);
    if (!bound?.local.every(({ ref }) => items.has(ref.index))) return;
    settings.set(row[0], bound);
  }
  return settings;
}

/** These choices are inert references. An execution still needs the host's current pin and grant. */
export function readSavedPlan(value: unknown, plate: number, items: ReadonlySet<number>): Plan | undefined {
  const fields = readShape(value, { edits: validEdits, selection: isGiven, settings: isList });
  if (!fields.ok) return;
  const selected = selection(fields.value.selection);
  const settings = readSettings(fields.value.settings, plate, items);
  return selected !== undefined && settings ? { edits: fields.value.edits, selection: selected, settings } : undefined;
}
