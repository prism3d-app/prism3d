import type { DocumentSnapshot, EditorDocument, EditorPlateId } from "./editor-document";
import { fileExtension, MODEL_EXTENSIONS } from "./kinds";
import { type LibraryModel, readLibraryModel, sameLibraryAccess, watchLibraryAccess } from "./library";
import type { PartRef } from "./part-membership";
import type { Notice, Ready } from "./worker-side";

export interface IntakeSource {
  readonly id: number;
  readonly name: string;
  readonly file: Blob;
  readonly library?: LibraryModel;
}

type LoadResult =
  | { readonly status: "ready"; readonly parts: readonly PartRef[]; readonly warnings: readonly Notice[] }
  | { readonly status: string };

export type PartStage =
  | { readonly status: "ready"; readonly count: number; readonly warnings: readonly Notice[]; accept(): boolean }
  | { readonly status: string; readonly accept?: never };

export function acceptsParts(shown: Ready | undefined, sourceNumber: number | null) {
  if (!shown) return false;
  if (sourceNumber === null) return true;
  const source = shown.plates.find(({ number }) => number === sourceNumber);
  return !!source && source.acceptsParts !== false;
}

function compatible(name: string) {
  const extension = fileExtension(name);
  return MODEL_EXTENSIONS.some((value) => value === extension);
}

/** Keeps staged geometry private until the user confirms one edit to a still-current plate. */
export class PartSources {
  #next = 0;
  readonly #retained = new Map<number, IntakeSource>();

  constructor(
    private readonly document: EditorDocument,
    private readonly signal: AbortSignal,
    private readonly load: (source: IntakeSource) => Promise<LoadResult | undefined>,
    private readonly discard: (id: number) => void,
    private readonly accessLost: () => void,
  ) {}

  snapshot(document: DocumentSnapshot) {
    const ids = new Set(document.plates.flatMap(({ membership }) => membership.added.map(({ source }) => source)));
    return Array.from(this.#retained.values()).filter(({ id }) => ids.has(id));
  }

  async restore(sources: readonly IntakeSource[]) {
    for (const source of sources) {
      if (source.library && !sameLibraryAccess(source.library)) return "library-access";
      const result = await this.load(source);
      if (this.signal.aborted || result?.status !== "ready") return "failed";
      if (source.library && !sameLibraryAccess(source.library)) return "library-access";
      this.#retain(source);
      this.#next = source.id;
    }
    return "ready";
  }

  async stage(to: EditorPlateId, input: File | LibraryModel, cancel: AbortSignal): Promise<PartStage> {
    const revision = this.document.untilEdited(to);
    if (!revision) return { status: "unplaced" };
    const incoming = await this.#source(input, AbortSignal.any([this.signal, revision, cancel]));
    if (typeof incoming === "string") return { status: incoming };
    const signals = [this.signal, revision, cancel];
    const lifetime = incoming.library?.runtime.sessionSignal;
    if (lifetime) signals.push(lifetime);
    return this.#stage(to, incoming, AbortSignal.any(signals));
  }

  async #source(input: File | LibraryModel, signal: AbortSignal): Promise<IntakeSource | string> {
    const library = input instanceof File ? undefined : input;
    const name = input instanceof File ? input.name : input.saved.fileName;
    if (!compatible(name)) return "unsupported";
    const file = input instanceof File ? input : await readLibraryModel(input, signal);
    if (signal.aborted) return "discarded";
    if (typeof file === "string") return file;
    return { id: ++this.#next, name, file, library };
  }

  async #stage(to: EditorPlateId, source: IntakeSource, signal: AbortSignal): Promise<PartStage> {
    if (signal.aborted) return { status: "discarded" };
    const drop = () => this.discard(source.id);
    signal.addEventListener("abort", drop, { once: true });
    const result = await this.load(source);
    if (signal.aborted || result?.status !== "ready" || !("parts" in result)) {
      signal.removeEventListener("abort", drop);
      return { status: signal.aborted ? "discarded" : (result?.status ?? "failed") };
    }
    return {
      status: "ready",
      count: result.parts.length,
      warnings: result.warnings,
      accept: () => {
        if (signal.aborted || this.#retained.has(source.id)) return false;
        // Editing the destination aborts its previous revision. Transfer staged ownership first.
        signal.removeEventListener("abort", drop);
        this.#retained.set(source.id, source);
        if (!this.document.editParts({ type: "add-parts", to, parts: result.parts })) {
          this.#retained.delete(source.id);
          drop();
          return false;
        }
        this.#retain(source);
        return true;
      },
    };
  }

  #retain(source: IntakeSource) {
    this.#retained.set(source.id, source);
    if (source.library) watchLibraryAccess(source.library, this.signal, this.accessLost);
  }

  close() {
    this.#retained.clear();
  }
}
