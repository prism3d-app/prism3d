import { notice } from "./model-summary";
import { isNote } from "./notice-kind";
import type { PartRef } from "./part-membership";
import { type Model, type Refused, readModel } from "./read-model";
import { PartSource } from "./source-parts";
import type { Notice } from "./worker-side";

export interface LoadParts {
  readonly type: "load-parts";
  readonly id: number;
  readonly source: number;
  readonly name: string;
  readonly file: Blob;
  readonly kernelBase?: string;
}

export type LoadedParts =
  | {
      readonly status: "ready";
      readonly parts: readonly PartRef[];
      readonly warnings: readonly Notice[];
      readonly notes: readonly Notice[];
    }
  | Refused
  | { readonly status: "failed" | "capacity" | "unplaced" | "invalid-source" | "discarded" };

// A candidate must be reviewable in one bounded reply. Refuse rather than hide parts or notices.
const MAX_PARTS_PER_SOURCE = 1_024;
const MAX_NOTICES_PER_SOURCE = 256;

// The per-file parser limits do not account for history retaining several sources. Bound the
// total bytes held alongside the primary, and the number of independently parsed source graphs.
const MIB = 1024 * 1024;
const ADDED_BYTES = 256 * MIB;
const ADDED_SOURCES = 16;
// 3MF also retains JS records and opaque packed face columns outside the mesh buffers we can count.
const MODEL_RECORD_RESERVE_BYTES = 8 * MIB;
const FACE_DATA_RESERVE_BYTES = 32 * MIB;

function retainedBytes(file: Blob, model: Model) {
  if (model.format === "stl") return file.size + model.mesh.points.buffer.byteLength;
  if (model.format !== "3mf") {
    return model.bodies.reduce(
      (total, { mesh }) => total + mesh.points.buffer.byteLength + mesh.triangles.buffer.byteLength,
      file.size,
    );
  }
  const { source } = model.project;
  let bytes = file.size + MODEL_RECORD_RESERVE_BYTES;
  let faceData = false;
  // Include unplaced definitions too. Count shared definitions once, not once per build occurrence.
  for (const { objects } of source.documents.values()) {
    for (const { shape } of objects.values()) {
      if ("points" in shape) {
        bytes +=
          shape.points.buffer.byteLength + shape.triangles.buffer.byteLength + shape.skippedFaces.buffer.byteLength;
        faceData ||= shape.attributes.size > 0;
      }
    }
  }
  for (const { bytes: data } of source.metadata.values()) bytes += data.buffer.byteLength;
  return faceData ? bytes + FACE_DATA_RESERVE_BYTES : bytes;
}

function forReview(source: PartSource): LoadedParts {
  const warnings: Notice[] = [];
  const notes: Notice[] = [];
  if (source.model.warnings.length > MAX_NOTICES_PER_SOURCE) return { status: "capacity" };
  const parts: PartRef[] = [];
  for (const { ref, origin } of source.occurrences()) {
    if (!origin) return { status: "unplaced" };
    if (parts.length >= MAX_PARTS_PER_SOURCE) return { status: "capacity" };
    parts.push(ref);
  }
  if (!parts.length) return { status: "unplaced" };
  for (const row of source.model.warnings) (isNote(row) ? notes : warnings).push(notice(row));
  return { status: "ready", parts, warnings, notes };
}

function loadInput({ name, file, kernelBase }: LoadParts) {
  return (
    typeof name === "string" &&
    (kernelBase === undefined || typeof kernelBase === "string") &&
    typeof file?.slice === "function" &&
    typeof file.arrayBuffer === "function" &&
    Number.isSafeInteger(file.size) &&
    file.size >= 0
  );
}

interface PendingLoad {
  readonly id: number;
  discarded: boolean;
}

/** Parse and stage without changing the document. Only a later membership references this data. */
export class StagedParts {
  readonly #sources = new Map<number, { readonly source: PartSource; readonly bytes: number }>();
  #bytes = 0;
  #last = 0;
  #loading: PendingLoad | undefined;

  get(id: number) {
    return this.#sources.get(id)?.source;
  }

  async load(request: LoadParts): Promise<LoadedParts> {
    const { source: id, file } = request;
    // A high-water mark prevents stale refs from resolving to different geometry, without tombstones.
    if (!Number.isSafeInteger(id) || id <= this.#last) return { status: "invalid-source" };
    if (this.#loading) return { status: "capacity" };
    this.#last = id;
    if (!loadInput(request)) return { status: "failed" };
    if (this.#sources.size >= ADDED_SOURCES || file.size > ADDED_BYTES - this.#bytes) return { status: "capacity" };

    const loading = { id, discarded: false };
    this.#loading = loading;
    try {
      return await this.#read(request, loading);
    } finally {
      this.#loading = undefined;
    }
  }

  async #read({ name, file, kernelBase }: LoadParts, loading: PendingLoad): Promise<LoadedParts> {
    try {
      const result = await readModel(name, file, kernelBase);
      if (loading.discarded) return { status: "discarded" };
      return result.status === "ready" ? this.#stage(loading.id, name, file, result.model) : result;
    } catch (error) {
      if (loading.discarded) return { status: "discarded" };
      return { status: error instanceof RangeError ? "capacity" : "failed" };
    }
  }

  #stage(id: number, name: string, file: Blob, model: Model): LoadedParts {
    const bytes = retainedBytes(file, model);
    if (bytes > ADDED_BYTES - this.#bytes) return { status: "capacity" };
    const source = new PartSource(id, name, file, model);
    const review = forReview(source);
    if (review.status === "ready") {
      this.#sources.set(id, { source, bytes });
      this.#bytes += bytes;
    }
    return review;
  }

  discard(id: number) {
    if (this.#loading?.id === id) this.#loading.discarded = true;
    const stored = this.#sources.get(id);
    if (!stored) return;
    this.#sources.delete(id);
    this.#bytes -= stored.bytes;
  }
}
