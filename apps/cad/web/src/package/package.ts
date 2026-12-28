import { Archive, ArchiveError, writeArchive } from "@prism3d/shared/archive";
import {
  DESIGN,
  FILES,
  isExpected,
  PACKAGE_LIMITS,
  type PackageLimits,
  RESULT,
  savedResult,
  textOf,
  verifiedFile,
} from "@prism3d/shared/cad";
import { digestOf, type Result, writeResult } from "@prism3d/shared/cad/result";
import type { Design } from "../design/design";
import { type ReadDesign, readDesign, writeDesign } from "../design/document";
import type { StepTypes } from "../design/step-types";

/** What the design needs from outside, by SHA-256. */
export type Files = ReadonlyMap<string, Uint8Array>;

interface Shown {
  /** Undefined when there is none, or when it cannot be read. It can be built again, so the design still opens. */
  readonly result: Result | undefined;
  /** The result was built from the design in this package. When not, say that it is older. */
  readonly isCurrent: boolean;
}

export type ReadPackage =
  | (Extract<ReadDesign, { status: "ready" }> & Shown & { readonly files: Files })
  | (Extract<ReadDesign, { status: "newer" }> & Shown)
  | { readonly status: "not-a-design" }
  | { readonly status: "too-large" }
  /** `at` is the file at fault. `field` is what is wrong in `design.json`. */
  | { readonly status: "damaged"; readonly at: string; readonly field?: string };

async function result(archive: Archive, limits: PackageLimits) {
  try {
    return await savedResult(archive, limits);
  } catch (error) {
    // It can be built again. Refusing the design over it could lose the only copy.
    if (!(error instanceof ArchiveError)) throw error;
    return undefined;
  }
}

async function files(archive: Archive): Promise<Files> {
  const read = new Map<string, Uint8Array>();
  for (const path of archive.paths.filter((path) => path.startsWith(FILES))) {
    const digest = path.slice(FILES.length);
    read.set(digest, await verifiedFile(archive, path));
  }
  return read;
}

/** The design's digest is of its bytes as saved, so that it can be compared even when the format is newer. */
async function shown(archive: Archive, design: Uint8Array, limits: PackageLimits): Promise<Shown> {
  const last = await result(archive, limits);
  return { result: last, isCurrent: last?.design === digestOf(design) };
}

async function read(file: Blob, types: StepTypes, limits: PackageLimits): Promise<ReadPackage> {
  const archive = await Archive.open(file, limits);
  if (!archive.has(DESIGN)) return { status: "not-a-design" };
  const bytes = await archive.read(DESIGN, limits.design);
  const design = readDesign(textOf(bytes) ?? "", types);
  if (design.status === "damaged") return { ...design, at: DESIGN };
  if (design.status === "not-a-design") return design;
  // A newer Prism3D may keep more in the package, and nothing here will save over it.
  if (design.status === "newer") return { ...design, ...(await shown(archive, bytes, limits)) };
  const unexpected = archive.paths.find((path) => !isExpected(path));
  if (unexpected !== undefined) return { status: "damaged", at: unexpected };
  return { ...design, ...(await shown(archive, bytes, limits)), files: await files(archive) };
}

/** Read a `.cad` file. Nothing in it is trusted. */
export async function readPackage(file: Blob, types: StepTypes, limits = PACKAGE_LIMITS): Promise<ReadPackage> {
  try {
    return await read(file, types, limits);
  } catch (error) {
    if (!(error instanceof ArchiveError)) throw error;
    return error.reason === "too-large" ? { status: "too-large" } : { status: "damaged", at: error.path };
  }
}

export interface PackageContent {
  readonly design: Design;
  readonly result?: Result | undefined;
  readonly files?: Files;
}

/** The files of the package by their path, in the order they are saved. */
function partsOf({ design, result: last, files: given }: PackageContent) {
  const encoder = new TextEncoder();
  const parts = new Map<string, Uint8Array>([[DESIGN, encoder.encode(writeDesign(design))]]);
  if (last) {
    const { text, meshes } = writeResult(last);
    parts.set(RESULT, encoder.encode(text));
    for (const [path, bytes] of meshes) parts.set(path, bytes);
  }
  // Named again from their bytes, so that a file saved here can always be opened.
  for (const bytes of given?.values() ?? []) parts.set(`${FILES}${digestOf(bytes)}`, bytes);
  return parts;
}

function fits(parts: ReadonlyMap<string, Uint8Array>, limits: PackageLimits) {
  const size = (path: string) => parts.get(path)?.length ?? 0;
  const total = [...parts.values()].reduce((sum, { length }) => sum + length, 0);
  const isSmall = size(DESIGN) <= limits.design && size(RESULT) <= limits.result;
  return isSmall && total <= limits.bytes && parts.size <= limits.entries;
}

/** A `.cad` file, or undefined when it would be too large to open again. */
export async function writePackage(content: PackageContent, limits = PACKAGE_LIMITS): Promise<Blob | undefined> {
  const parts = partsOf(content);
  if (!fits(parts, limits)) return undefined;
  const file = await writeArchive(parts);
  return file.size <= limits.bytes ? file : undefined;
}
