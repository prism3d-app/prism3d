import { Archive, ArchiveError } from "../archive";
import { digestOf, isDigest } from "./digest";
import { type ResultBody, readResult } from "./result";
import { bodyShape, FORMAT, isList, isRecord, isVersion, MAX_BODY_NAMES, readShape, VERSION } from "./shape";

export { type FileDigest, isDigest } from "./digest";

const MIB = 1024 * 1024;
export const DESIGN = "design.json";
export const RESULT = "result.json";
export const FILES = "files/";
const MESHES = "result/";
const MAX_FILES = 1_000;
export const PACKAGE_LIMITS = {
  /** As much as Projects puts in one download of a project. */
  bytes: 512 * MIB,
  entries: 2 + MAX_BODY_NAMES + MAX_FILES,
  design: 32 * MIB,
  result: 4 * MIB,
};
export type PackageLimits = typeof PACKAGE_LIMITS;

const isUnder = (folder: string, path: string) => path.startsWith(folder) && isDigest(path.slice(folder.length));
export const isExpected = (path: string) =>
  path === DESIGN || path === RESULT || isUnder(FILES, path) || isUnder(MESHES, path);

/** The text, or undefined for bytes that are not text. */
export function textOf(bytes: Uint8Array) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (error instanceof RangeError) throw error;
    // The caller says what the file should have been.
    return undefined;
  }
}

function json(bytes: Uint8Array, path: string): unknown {
  try {
    return JSON.parse(textOf(bytes) ?? "");
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new ArchiveError("damaged", path);
  }
}

async function resultIndex(archive: Archive, limits: PackageLimits) {
  if (!archive.has(RESULT)) return undefined;
  return json(await archive.read(RESULT, limits.result), RESULT);
}

async function loadMeshes(archive: Archive, file: unknown, checked?: Set<string>) {
  const result = await readResult(file, (path) => {
    checked?.add(path);
    return archive.read(path);
  });
  if (!result) throw new ArchiveError("damaged", RESULT);
  return result;
}

export async function savedResult(archive: Archive, limits: PackageLimits) {
  const file = await resultIndex(archive, limits);
  return file === undefined ? undefined : loadMeshes(archive, file);
}

/** Both package directories name files by their content digest. */
export async function verifiedFile(archive: Archive, path: string) {
  const bytes = await archive.read(path);
  if (digestOf(bytes) !== path.slice(path.indexOf("/") + 1)) throw new ArchiveError("damaged", path);
  return bytes;
}

function bodyNames(entries: unknown) {
  const names = new Map<string, string>();
  if (!isList(entries)) throw new ArchiveError("damaged", DESIGN);
  if (entries.length > MAX_BODY_NAMES) throw new ArchiveError("too-large", DESIGN);
  for (const entry of entries) {
    const body = readShape(entry, bodyShape);
    if (!body.ok || names.has(body.value.id)) throw new ArchiveError("damaged", DESIGN);
    names.set(body.value.id, body.value.name);
  }
  return names;
}

/** Read no design commands or step inputs. The result contains the actual placed bodies; names are optional. */
function labels(bytes: Uint8Array) {
  const file = json(bytes, DESIGN);
  if (!isRecord(file) || file["format"] !== FORMAT || !isVersion(file["version"])) {
    throw new ArchiveError("damaged", DESIGN);
  }
  const newer = file["version"] > VERSION;
  return { newer, names: newer ? new Map<string, string>() : bodyNames(file["bodies"]) };
}

type SavedBodies =
  | { readonly status: "ready"; readonly bodies: readonly (ResultBody & { readonly name: string | null })[] }
  | { readonly status: "no-result" | "out-of-date" }
  | { readonly status: ArchiveError["reason"]; readonly at: string };

async function checkRemaining(archive: Archive, checked: ReadonlySet<string>, newer: boolean) {
  for (const path of archive.paths) {
    if (checked.has(path)) continue;
    if (isExpected(path)) await verifiedFile(archive, path);
    else if (newer) await archive.read(path);
    else throw new ArchiveError("damaged", path);
  }
}

async function current(archive: Archive, limits: PackageLimits): Promise<SavedBodies> {
  const bytes = await archive.read(DESIGN, limits.design);
  const { names, newer } = labels(bytes);
  const index = await resultIndex(archive, limits);
  if (index === undefined) return { status: "no-result" };
  if (!isRecord(index) || !isDigest(index["design"])) throw new ArchiveError("damaged", RESULT);
  if (index["design"] !== digestOf(bytes)) return { status: "out-of-date" };
  const checked = new Set([DESIGN, RESULT]);
  const result = await loadMeshes(archive, index, checked);
  if (!result.bodies.length) return { status: "no-result" };
  await checkRemaining(archive, checked, newer);
  return {
    status: "ready",
    bodies: result.bodies.map((body) => ({ ...body, name: names.get(body.id) ?? null })),
  };
}

/** For consumers that cannot rebuild a design, never substitute an older shape. */
export async function readSavedBodies(file: Blob, limits = PACKAGE_LIMITS): Promise<SavedBodies> {
  try {
    return await current(await Archive.open(file, limits), limits);
  } catch (error) {
    if (!(error instanceof ArchiveError)) throw error;
    return { status: error.reason, at: error.path };
  }
}
