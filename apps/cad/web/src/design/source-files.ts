import { type FileDigest, isDigest, PACKAGE_LIMITS } from "@prism3d/shared/cad";
import { digestOf } from "@prism3d/shared/cad/result";
import { MAX_BODY_NAMES } from "@prism3d/shared/cad/shape";
import type { Design } from "./design";
import { accept, invalid, type Outcome, refuse } from "./refusal";
import type { StepTypes } from "./step-types";

/** Binary contents are private to the history, not part of a published DesignState. */
export type SourceFiles = ReadonlyMap<FileDigest, Uint8Array>;
export type SourceReader = Pick<SourceFiles, "has" | "get">;
export type RecoveryFiles = ReadonlyMap<FileDigest, Blob>;
type OwnedFiles = ReadonlyMap<FileDigest, Uint8Array<ArrayBuffer>>;
export interface SourceOptions {
  readonly files?: SourceFiles | undefined;
  readonly maxBytes?: number;
}

export const MAX_SOURCE_FILES = PACKAGE_LIMITS.entries - MAX_BODY_NAMES - 2;
const tooLarge = refuse({ code: "too-large" });

function* attachments(design: Design, types: StepTypes) {
  for (const step of design.steps) {
    for (const leaf of types.leaves(step)) {
      if (leaf.kind === "attachment") yield { step: step.id, field: leaf.field, digest: leaf.digest };
    }
  }
}

function copy(files: SourceFiles) {
  return new Map(Array.from(files, ([key, bytes]) => [key, new Uint8Array(bytes)] as const));
}

/** The reader already checked the original package. Keep even unrecognized attachments on save. */
function openedFiles(design: Design, types: StepTypes, files: SourceFiles = new Map()) {
  const owned = copy(files);
  const opaque = new Map(owned);
  for (const { digest } of attachments(design, types)) opaque.delete(digest);
  return { owned, opaque };
}

export interface Revision {
  readonly design: Design;
  readonly files: OwnedFiles;
}

export const capture = ({ design, files }: Revision) => ({ design, files: copy(files) });

/** A revision's file reader cannot mutate history, even when an engine owns its input buffer. */
export function sourceReader(files: SourceFiles): SourceReader {
  return {
    has: (digest) => files.has(digest),
    get: (digest) => {
      const bytes = files.get(digest);
      return bytes && new Uint8Array(bytes);
    },
  };
}

/** Old versions are available for undo, not a source of implicit inputs to a new edit. */
function retained(earlier: readonly Revision[], current: Revision) {
  const all = new Map(current.files);
  for (const revision of earlier) {
    for (const [key, bytes] of revision.files) all.set(key, bytes);
  }
  return all;
}

const validEntry = (digest: string, bytes: Uint8Array) =>
  isDigest(digest) && bytes instanceof Uint8Array && bytes.byteLength > 0;

/** Bound both the complete incoming batch and the distinct versions retained after a commit. */
function fits(given: SourceFiles, all: SourceFiles, maxBytes: number) {
  let budget = maxBytes;
  for (const bytes of all.values()) budget -= bytes.byteLength;
  let incoming = 0;
  for (const [digest, bytes] of given) {
    if (!validEntry(digest, bytes)) return invalid("files");
    incoming += bytes.byteLength;
    if (!all.has(digest)) budget -= bytes.byteLength;
  }
  return budget >= 0 && incoming <= maxBytes ? undefined : tooLarge;
}

function checked(given: SourceFiles, all: OwnedFiles, maxBytes: number): Outcome<OwnedFiles> {
  if (!(given instanceof Map)) return invalid("files");
  if (given.size > MAX_SOURCE_FILES) return tooLarge;
  const refusal = fits(given, all, maxBytes);
  if (refusal) return refusal;
  const incoming = new Map<FileDigest, Uint8Array<ArrayBuffer>>();
  for (const [digest, bytes] of given) {
    const snapshot = new Uint8Array(bytes);
    if (digestOf(snapshot) !== digest) return invalid("files");
    incoming.set(digest, all.get(digest) ?? snapshot);
  }
  return accept(incoming);
}

/** Validate the final group as a whole before publishing any design or binary data. */
export class Sources {
  readonly #opaque: OwnedFiles;
  readonly #maxBytes: number;
  readonly #blobs = new WeakMap<Uint8Array, Blob>();
  readonly #checkpoints = new WeakMap<SourceFiles, RecoveryFiles>();
  readonly initial: Revision;

  constructor(
    design: Design,
    private readonly types: StepTypes,
    options: SourceOptions,
  ) {
    const { owned, opaque } = openedFiles(design, types, options.files);
    this.#opaque = opaque;
    this.#maxBytes = Math.min(options.maxBytes ?? PACKAGE_LIMITS.bytes, PACKAGE_LIMITS.bytes);
    this.initial = { design, files: owned };
  }

  recovery(files: OwnedFiles): RecoveryFiles {
    const saved = this.#checkpoints.get(files);
    if (saved) return saved;
    const blobs = new Map<string, Blob>();
    for (const [digest, bytes] of files) {
      const blob = this.#blobs.get(bytes) ?? new Blob([bytes]);
      this.#blobs.set(bytes, blob);
      blobs.set(digest, blob);
    }
    this.#checkpoints.set(files, blobs);
    return blobs;
  }

  prepare(earlier: readonly Revision[], current: Revision, design: Design, given?: SourceFiles): Outcome<Revision> {
    if (given === undefined && current.design.steps === design.steps) return accept({ design, files: current.files });
    if (given === undefined) return this.#resolve(current, design, new Map());
    const added = checked(given, retained(earlier, current), this.#maxBytes);
    if (!added.ok) return added;
    return this.#resolve(current, design, added.value);
  }

  #resolve(current: Revision, design: Design, added: OwnedFiles): Outcome<Revision> {
    const files = new Map(this.#opaque);
    const pending = new Set(added.keys());
    for (const { digest, step, field } of attachments(design, this.types)) {
      const bytes = current.files.get(digest) ?? added.get(digest);
      if (bytes) files.set(digest, bytes);
      else if (!this.#wasMissing(current.design, step, digest)) return refuse({ code: "not-found", field });
      pending.delete(digest);
    }
    if (pending.size) return invalid("files");
    if (files.size > MAX_SOURCE_FILES) return tooLarge;
    const unchanged =
      files.size === current.files.size && [...files.keys()].every((digest) => current.files.has(digest));
    return accept({ design, files: unchanged ? current.files : files });
  }

  // A step can keep depending on the same missing source even if a list edit moves its index.
  #wasMissing(design: Design, id: string, digest: string) {
    const old = design.steps.find((step) => step.id === id);
    return old && this.types.leaves(old).some((leaf) => leaf.kind === "attachment" && leaf.digest === digest);
  }
}
