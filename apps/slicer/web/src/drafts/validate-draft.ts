import { isList, isRecord } from "@prism3d/shared/cad/shape";
import { type SavedRevision, sameRevision } from "@prism3d/shared/library";
import type { DocumentSnapshot } from "../open/editor-document";
import { selectionKey } from "../open/editor-plan";
import { fileExtension, MODEL_EXTENSIONS } from "../open/kinds";
import { isPartRef, isPlacement, partIndex } from "../open/part-placements";
import { CONTROL_BYTES, validEdits } from "../open/plate-input";
import {
  type DraftInfo,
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

function libraryRevision(value: unknown): value is SavedRevision {
  if (!isRecord(value)) return false;
  const { projectId, projectTitle, fileId, revisionId, revision, fileName } = value;
  return (
    key(projectId) &&
    name(projectTitle) &&
    key(fileId) &&
    key(revisionId) &&
    count(revision, 0xffffffff) &&
    modelName(fileName)
  );
}
const isSource = (value: unknown): value is DraftSource =>
  value instanceof Blob ? value.size > 0 : libraryRevision(value);

export function draftInfo(value: unknown): value is DraftInfo {
  return (
    isRecord(value) &&
    value["version"] === 1 &&
    key(value["id"]) &&
    key(value["stamp"]) &&
    key(value["profile"]) &&
    modelName(value["name"]) &&
    partIndex(value["bytes"]) &&
    value["bytes"] <= MAX_DRAFT_BYTES &&
    partIndex(value["editedAt"]) &&
    (value["base"] === undefined || libraryRevision(value["base"]))
  );
}

function draftParts(value: unknown): value is DraftPayload["sources"] {
  if (!isList(value) || value.length > MAX_DRAFT_SOURCES) return false;
  let previous = 0;
  for (const source of value) {
    if (!isRecord(source) || !partIndex(source["id"]) || source["id"] <= previous) return false;
    if (!modelName(source["name"]) || !isSource(source["source"])) return false;
    previous = source["id"];
  }
  return true;
}

const scalar = (value: unknown) =>
  typeof value === "boolean" || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
const values = (value: unknown) => isRecord(value) && Object.values(value).every(scalar);

function volume(value: unknown) {
  return value === undefined || (isRecord(value) && partIndex(value["part"]) && partIndex(value["first"]));
}

function selection(value: unknown) {
  if (!isRecord(value)) return;
  const { distributionId, key: build, slots } = value;
  return name(distributionId) && name(build) && count(slots, 256) ? { distributionId, key: build, slots } : undefined;
}

type Budget = { remaining: number };

function limited(value: readonly unknown[], budget: Budget, valid: (value: unknown) => boolean) {
  budget.remaining -= value.length;
  return budget.remaining >= 0 && Array.from(value).every(valid);
}

function profile(
  value: unknown,
  ref: (value: unknown) => boolean,
  budget: Budget,
): value is { distributionId: string; filaments: readonly unknown[] } {
  if (!isRecord(value)) return false;
  const { machine, process, filaments, local } = value;
  return (
    name(value["distributionId"]) &&
    values(machine) &&
    values(process) &&
    isList(filaments) &&
    filaments.length <= 256 &&
    filaments.every(values) &&
    isList(local) &&
    limited(
      local,
      budget,
      (entry) => isRecord(entry) && ref(entry["ref"]) && values(entry["values"]) && volume(entry["volume"]),
    )
  );
}

function plan(value: unknown, ref: (value: unknown) => boolean, budget: Budget) {
  if (value === null) return true;
  if (!isRecord(value) || !validEdits(value["edits"])) return false;
  const { selection: selected, settings } = value;
  if (selected !== null && !selection(selected)) return false;
  if (!(settings instanceof Map) || settings.size > 256) return false;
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

function membership(value: unknown, ref: (value: unknown) => boolean, budget: Budget) {
  if (!isRecord(value)) return false;
  const { excluded, added, placements } = value;
  return (
    isList(excluded) &&
    limited(excluded, budget, partIndex) &&
    isList(added) &&
    limited(added, budget, ref) &&
    (placements === undefined ||
      (isList(placements) && limited(placements, budget, (entry) => isPlacement(entry) && ref(entry.part))))
  );
}

function plate(value: unknown, ref: (value: unknown) => boolean, budget: Budget) {
  if (!isRecord(value)) return false;
  const { id, sourceNumber, name, locked, lockedParts } = value;
  return (
    typeof id === "string" &&
    /^plate[1-9]\d{0,9}$/.test(id) &&
    (sourceNumber === null || count(sourceNumber, 0xffffffff)) &&
    (name === null || (typeof name === "string" && name.length <= 256)) &&
    typeof locked === "boolean" &&
    isList(lockedParts) &&
    limited(lockedParts, budget, ref) &&
    membership(value["membership"], ref, budget) &&
    plan(value["plan"], ref, budget)
  );
}

function document(value: unknown, sources: DraftPayload["sources"]): value is DocumentSnapshot {
  if (!isRecord(value)) return false;
  const { plates, nextPlate, nextCopy } = value;
  if (
    !isList(plates) ||
    !count(plates.length, MAX_PLATES) ||
    !count(nextPlate, 0xffffffff) ||
    !count(nextCopy, 0xffffffff)
  )
    return false;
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
  if (!document(value, sources)) return false;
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

export function draftPayload(value: unknown, { base, bytes }: DraftInfo): value is DraftPayload {
  if (!isRecord(value)) return false;
  const { source, sources, baseline } = value;
  if (!isSource(source) || !draftParts(sources)) return false;
  if (!base && !(source instanceof Blob)) return false;
  const checkpoint = !!base && (source instanceof Blob || !sameRevision(source, base));
  if (checkpoint ? !boundedDocument(baseline, sources) : baseline !== undefined) return false;
  return (
    localBytes(source) + sources.reduce((total, entry) => total + localBytes(entry.source), 0) === bytes &&
    boundedDocument(value["document"], sources)
  );
}
