import { ArchiveError } from "@prism3d/shared/archive";
import { isFlag, isGiven, isList, isRecord, optional, readShape } from "@prism3d/shared/cad/shape";
import type { RevisionSelection } from "@prism3d/shared/library";
import { type DraftPart, isPartValues } from "../open/draft-parts";
import type { EditorPlateId } from "../open/editor-document";
import type { GlobalProcess, Plan } from "../open/editor-plan";
import { isFilamentSlot } from "../open/part-filaments";
import { partIndex } from "../open/part-placements";
import { isPhysicalTargetSelection } from "../open/physical-target";
import type { Overrides } from "../open/plate-input";
import type { PhysicalTargetSelection } from "../physical-target/selection";
import { isPrintSetup, type PrintSetup } from "../profiles/snapshot";
import { isDraftValues, validDraftScopes } from "../settings/draft-fields";
import { isGlobalProcess, readSavedPlan, type SavedPlan } from "./saved-plan";
import type { Model } from "./settings";

export const EDITABLE_PATH = "Metadata/prism3d-slicer.json";
export const EDITABLE_KEY = EDITABLE_PATH.toLowerCase();
export const EDITABLE_METADATA_BYTES = 4 * 1024 * 1024;
export const EDITABLE_PLATES = 256;

export interface OriginCredit {
  readonly name: string;
  readonly revision?: RevisionSelection;
  readonly credit?: readonly (readonly [string, string])[];
}

export interface SavedPlate {
  readonly id: EditorPlateId;
  readonly name: string | null;
  readonly locked: boolean;
  readonly draftProcess?: Overrides["process"];
  readonly parts: readonly {
    readonly item: number;
    readonly object: number;
    readonly locked: boolean;
    readonly source: number;
    readonly filament?: number;
    readonly draftProcess?: Overrides["process"];
  }[];
  readonly plan: SavedPlan | null;
}

export interface EditableManifest {
  readonly version: 1;
  readonly nextPlate: number;
  readonly nextCopy: number;
  readonly physicalTarget?: PhysicalTargetSelection;
  readonly printSetup?: PrintSetup;
  readonly globalProcess?: GlobalProcess;
  readonly draftProcess?: Overrides["process"];
  readonly plates: readonly SavedPlate[];
  readonly origins: readonly OriginCredit[];
}

type RestoredPlate = Omit<SavedPlate, "plan"> & {
  readonly plan: Plan | null;
  readonly draftParts?: readonly DraftPart[];
};
export type RestoredManifest = Omit<EditableManifest, "plates"> & { readonly plates: readonly RestoredPlate[] };

const text = (value: unknown): value is string => typeof value === "string" && value.length <= 4096;
const counter = (value: unknown): value is number => partIndex(value) && value > 0 && value <= 0xffffffff;

function only(value: Readonly<Record<string, unknown>>, keys: readonly string[]) {
  return Object.keys(value).every((key) => keys.includes(key));
}

function revision(value: unknown): value is RevisionSelection {
  return (
    isRecord(value) &&
    only(value, ["projectId", "fileId", "revisionId"]) &&
    text(value["projectId"]) &&
    text(value["fileId"]) &&
    text(value["revisionId"])
  );
}

function credit(value: unknown): value is OriginCredit["credit"] {
  return (
    Array.isArray(value) &&
    value.length <= 64 &&
    value.every((entry: unknown) => Array.isArray(entry) && entry.length === 2 && entry.every(text))
  );
}

function validOrigin(value: unknown): value is OriginCredit {
  if (!isRecord(value) || !only(value, ["name", "revision", "credit"]) || !text(value["name"])) return false;
  const { revision: base, credit: fields } = value;
  return (base === undefined || revision(base)) && (fields === undefined || credit(fields));
}

function plateId(value: unknown): value is EditorPlateId {
  return typeof value === "string" && /^plate[1-9]\d{0,9}$/.test(value) && counter(Number(value.slice(5)));
}

const partFields = {
  item: partIndex,
  object: isGiven,
  locked: isFlag,
  source: partIndex,
  filament: optional(isFilamentSlot),
  draftProcess: optional(isPartValues),
};

function part(value: unknown, items: Map<number, number>, originCount: number): value is SavedPlate["parts"][number] {
  const fields = readShape(value, partFields);
  if (!fields.ok) return false;
  const { item, object, source } = fields.value;
  return source < originCount && items.get(item) === object && items.delete(item);
}

function restoreDraftParts(parts: SavedPlate["parts"], plate: number) {
  const draftParts: DraftPart[] = [];
  for (const { item, draftProcess: values } of parts) {
    if (values) draftParts.push({ ref: { source: 0, plate, index: item }, values });
  }
  return draftParts;
}

const plateFields = {
  id: plateId,
  name: (value: unknown): value is string | null =>
    value === null || (typeof value === "string" && value.length <= 256),
  locked: isFlag,
  draftProcess: optional(isDraftValues),
  parts: isList,
  plan: isGiven,
};

function plate(
  value: unknown,
  items: Map<number, number>,
  originCount: number,
  number: number,
): RestoredPlate | undefined {
  const fields = readShape(value, plateFields);
  if (!fields.ok) return;
  const { id, name, locked, parts, plan, draftProcess } = fields.value;
  if (parts.length > items.size) return;
  const checked = parts.filter((entry) => part(entry, items, originCount));
  if (checked.length !== parts.length) return;
  const restored = plan === null ? null : readSavedPlan(plan, number, new Set(checked.map(({ item }) => item)));
  if (restored === undefined) return;
  const draftParts = restoreDraftParts(checked, number);
  return {
    id,
    name,
    locked,
    parts: checked,
    plan: restored,
    ...(draftProcess && { draftProcess }),
    ...(draftParts.length && { draftParts }),
  };
}

const manifestFields = {
  version: (value: unknown): value is 1 => value === 1,
  plates: (value: unknown): value is readonly unknown[] =>
    isList(value) && value.length > 0 && value.length <= EDITABLE_PLATES,
  origins: (value: unknown): value is readonly OriginCredit[] =>
    isList(value) && value.length > 0 && value.length <= 20_001 && value.every(validOrigin),
  nextPlate: counter,
  nextCopy: counter,
  physicalTarget: optional(isPhysicalTargetSelection),
  printSetup: optional(isPrintSetup),
  globalProcess: optional(isGlobalProcess),
  draftProcess: optional(isDraftValues),
};

function restorePlates(plates: readonly unknown[], items: Map<number, number>, origins: number, nextPlate: number) {
  const ids = new Set<EditorPlateId>();
  const restored: RestoredPlate[] = [];
  for (const value of plates) {
    const entry = plate(value, items, origins, restored.length + 1);
    if (!entry || ids.has(entry.id) || Number(entry.id.slice(5)) >= nextPlate) return;
    ids.add(entry.id);
    restored.push(entry);
  }
  return items.size ? undefined : restored;
}

function decode(value: unknown, items: Map<number, number>): RestoredManifest | undefined {
  const fields = readShape(value, manifestFields);
  if (!fields.ok) return;
  const { version, origins, nextPlate, nextCopy, physicalTarget, globalProcess, draftProcess } = fields.value;
  const plates = restorePlates(fields.value.plates, items, origins.length, nextPlate);
  if (!plates || !validDraftScopes(draftProcess, plates)) return;
  return {
    version,
    plates,
    origins,
    nextPlate,
    nextCopy,
    ...(physicalTarget && { physicalTarget }),
    ...(fields.value.printSetup && { printSetup: fields.value.printSetup }),
    ...(globalProcess && { globalProcess }),
    ...(draftProcess && { draftProcess }),
  };
}

/** The manifest names each Core build item once; it cannot import files or authorize a revision. */
export function readEditableManifest(model: Model): RestoredManifest | undefined {
  const part = model.metadata.get(EDITABLE_KEY);
  if (!part) return;
  if (part.bytes.length > EDITABLE_METADATA_BYTES) throw new ArchiveError("too-large", part.path);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(part.bytes));
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new ArchiveError("damaged", part.path);
  }
  const decoded = decode(value, new Map(model.items.map(({ index, id }) => [index, id])));
  if (!decoded) throw new ArchiveError("damaged", part.path);
  return decoded;
}
