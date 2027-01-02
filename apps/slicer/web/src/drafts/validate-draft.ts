import { type Check, isFlag, isGiven, isList, isRecord, optional, readShape } from "@prism3d/shared/cad/shape";
import { type SavedRevision, sameRevision } from "@prism3d/shared/library";
import { isGlobalProcess } from "../import/saved-plan";
import { isDraftPart, validDraftMembers } from "../open/draft-parts";
import type { DocumentSnapshot } from "../open/editor-document";
import { selectionKey } from "../open/editor-plan";
import { fileExtension, MODEL_EXTENSIONS } from "../open/kinds";
import { isPartFilament, validFilamentMembers } from "../open/part-filaments";
import { isPartRef, isPlacement, partIndex } from "../open/part-placements";
import { isPhysicalTargetSelection } from "../open/physical-target";
import { CONTROL_BYTES, validEdits } from "../open/plate-input";
import { isPrintSetup } from "../profiles/snapshot";
import { isDraftValues, validDraftScopes } from "../settings/draft-fields";
import {
  type DraftInfo,
  type DraftPart,
  type DraftPayload,
  type DraftSource,
  localBytes,
  MAX_DRAFT_BYTES,
  MAX_DRAFT_SOURCES,
} from "./draft";

const MAX_PLATES = 256;
const MAX_PLACEMENT_RECORDS = 40_000;
const MAX_DOCUMENT_UNITS = 4 * CONTROL_BYTES;
const key = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128;
const name = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096;
const count = (value: unknown, limit: number): value is number => partIndex(value) && value > 0 && value <= limit;
const modelName = (value: unknown): value is string =>
  name(value) && MODEL_EXTENSIONS.some((extension) => extension === fileExtension(value));
const nullable =
  <T>(check: Check<T>): Check<T | null> =>
  (value): value is T | null =>
    value === null || check(value);
const draftVersion = (value: unknown): value is 1 => value === 1;
const deviceBytes = (value: unknown): value is number => partIndex(value) && value <= MAX_DRAFT_BYTES;
const plateId = (value: unknown): value is string => typeof value === "string" && /^plate[1-9]\d{0,9}$/.test(value);
const plateName = (value: unknown): value is string => typeof value === "string" && value.length <= 256;
const ordinal = (value: unknown): value is number => count(value, 0xffffffff);
const validTarget = optional(isPhysicalTargetSelection);
const validSetup = optional(isPrintSetup);
const validGlobals = optional(isGlobalProcess);
const validDraftProcess = optional(isDraftValues);

function libraryRevision(value: unknown): value is SavedRevision {
  return readShape(value, {
    projectId: key,
    projectTitle: name,
    fileId: key,
    revisionId: key,
    revision: ordinal,
    fileName: modelName,
    branchedFrom: optional(ordinal),
  }).ok;
}
const isSource = (value: unknown): value is DraftSource =>
  value instanceof Blob ? value.size > 0 : libraryRevision(value);

export function draftInfo(value: unknown): value is DraftInfo {
  return readShape(value, {
    version: draftVersion,
    id: key,
    stamp: key,
    profile: key,
    name: modelName,
    bytes: deviceBytes,
    editedAt: partIndex,
    base: optional(libraryRevision),
  }).ok;
}

const part = { id: ordinal, name: modelName, source: isSource } satisfies Record<keyof DraftPart, Check<unknown>>;

function draftParts(value: unknown): value is DraftPayload["sources"] {
  if (!isList(value) || value.length > MAX_DRAFT_SOURCES) return false;
  let previous = 0;
  for (const entry of value) {
    const parsed = readShape(entry, part);
    if (!parsed.ok || parsed.value.id <= previous) return false;
    previous = parsed.value.id;
  }
  return true;
}

const scalar = (value: unknown) =>
  typeof value === "boolean" || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
const values = (value: unknown): value is Readonly<Record<string, unknown>> =>
  isRecord(value) && Object.values(value).every(scalar);
const filaments = (value: unknown): value is readonly unknown[] =>
  isList(value) && value.length <= 256 && Array.from(value).every(values);

function volume(value: unknown) {
  return value === undefined || (isRecord(value) && partIndex(value["part"]) && partIndex(value["first"]));
}

function selection(value: unknown) {
  if (!isRecord(value)) return;
  const { distributionId, key: build, slots } = value;
  return name(distributionId) && name(build) && count(slots, 256) ? { distributionId, key: build, slots } : undefined;
}

type Budget = { remaining: number };

function limited(budget: Budget, valid: (value: unknown) => boolean): Check<readonly unknown[]> {
  return (value): value is readonly unknown[] => {
    if (!isList(value)) return false;
    budget.remaining -= value.length;
    return budget.remaining >= 0 && Array.from(value).every(valid);
  };
}

function profile(
  value: unknown,
  ref: (value: unknown) => boolean,
  budget: Budget,
): value is { distributionId: string; filaments: readonly unknown[] } {
  return readShape(value, {
    distributionId: name,
    machine: values,
    process: values,
    filaments,
    local: limited(
      budget,
      (entry) => isRecord(entry) && ref(entry["ref"]) && values(entry["values"]) && volume(entry["volume"]),
    ),
  }).ok;
}

const selectedPlan: Check<unknown> = (value): value is unknown => !!selection(value);
const settingsMap: Check<ReadonlyMap<unknown, unknown>> = (value): value is ReadonlyMap<unknown, unknown> =>
  value instanceof Map && value.size <= 256;

function plan(value: unknown, ref: (value: unknown) => boolean, budget: Budget) {
  if (value === null) return true;
  const parsed = readShape(value, { selection: nullable(selectedPlan), edits: validEdits, settings: settingsMap });
  if (!parsed.ok) return false;
  const { settings } = parsed.value;
  for (const [id, override] of settings) {
    if (typeof id !== "string" || !profile(override, ref, budget)) return false;
    if (!validProfileKey(id, override)) return false;
  }
  budget.remaining -= settings.size;
  return budget.remaining >= 0;
}

function validProfileKey(id: string, override: { distributionId: string; filaments: readonly unknown[] }) {
  if (id.length > CONTROL_BYTES) return false;
  try {
    const [distributionId, build, slots]: unknown[] = JSON.parse(id);
    const selected = selection({ distributionId, key: build, slots });
    return (
      !!selected &&
      selected.distributionId === override.distributionId &&
      selected.slots === override.filaments.length &&
      selectionKey(selected) === id
    );
  } catch {
    return false;
  }
}

function plate(value: unknown, ref: (value: unknown) => boolean, budget: Budget) {
  const parsed = readShape(value, {
    id: plateId,
    sourceNumber: nullable(ordinal),
    name: nullable(plateName),
    locked: isFlag,
    lockedParts: limited(budget, ref),
    filaments: optional(limited(budget, (entry) => isPartFilament(entry) && ref(entry.ref))),
    membership: isRecord,
    plan: isGiven,
    draftProcess: validDraftProcess,
    draftParts: optional(limited(budget, (entry) => isDraftPart(entry) && ref(entry.ref))),
  });
  if (!parsed.ok) return false;
  const membership = readShape(parsed.value.membership, {
    excluded: limited(budget, partIndex),
    added: limited(budget, ref),
    placements: optional(limited(budget, (entry) => isPlacement(entry) && ref(entry.part))),
  });
  return membership.ok && plan(parsed.value.plan, ref, budget);
}

function validSettings(value: Readonly<Record<string, unknown>>) {
  const { physicalTarget, printSetup, globalProcess, draftProcess } = value;
  if (!validTarget(physicalTarget) || !validSetup(printSetup)) return false;
  return validGlobals(globalProcess) && validDraftProcess(draftProcess);
}

function document(value: unknown, sources: DraftPayload["sources"]): value is DocumentSnapshot {
  if (!isRecord(value)) return false;
  const { plates, nextPlate, nextCopy } = value;
  if (!isList(plates) || !count(plates.length, MAX_PLATES)) return false;
  if (!ordinal(nextPlate) || !ordinal(nextCopy) || !validSettings(value)) return false;
  const sourceIds = new Set([0, ...sources.map(({ id }) => id)]);
  const ref = (value: unknown) => isPartRef(value) && sourceIds.has(value.source) && (value.copy ?? 0) < nextCopy;
  const budget = { remaining: MAX_PLACEMENT_RECORDS };
  return validPlates(plates, nextPlate, (value) => plate(value, ref, budget));
}

function validPlates(plates: readonly unknown[], nextPlate: number, compatible: (value: unknown) => boolean) {
  const ids = new Set<number>();
  for (const row of plates) {
    if (!compatible(row)) return false;
    const id = Number((row as { id: string }).id.slice(5));
    if (ids.has(id) || id >= nextPlate) return false;
    ids.add(id);
  }
  return true;
}

function boundedDocument(value: unknown, sources: DraftPayload["sources"]): value is DocumentSnapshot {
  if (!document(value, sources) || !validDraftScopes(value.draftProcess, value.plates)) return false;
  if (!validDraftMembers(value.plates) || !validFilamentMembers(value.plates)) return false;
  // IndexedDB keeps Map entries. Count them too, without converting the stored overlay to JSON.
  try {
    return (
      JSON.stringify(value, (_, entry: unknown) => (entry instanceof Map ? Array.from(entry) : entry)).length <=
      MAX_DOCUMENT_UNITS
    );
  } catch {
    return false;
  }
}

function validBaseline(
  { source, sources, baseline }: Pick<DraftPayload, "source" | "sources"> & { baseline: unknown },
  base: DraftInfo["base"],
) {
  if (!base) return source instanceof Blob && baseline === undefined;
  if (!(source instanceof Blob) && sameRevision(source, base)) return baseline === undefined;
  return boundedDocument(baseline, sources);
}

export function draftPayload(value: unknown, { base, bytes }: DraftInfo): value is DraftPayload {
  const parsed = readShape(value, {
    source: isSource,
    sources: draftParts,
    document: isRecord,
    baseline: optional(isRecord),
  });
  if (!parsed.ok) return false;
  const { source, sources, document } = parsed.value;
  return (
    localBytes(source) + sources.reduce((total, entry) => total + localBytes(entry.source), 0) === bytes &&
    boundedDocument(document, sources) &&
    validBaseline(parsed.value, base)
  );
}
