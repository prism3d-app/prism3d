import type { DocumentSnapshot, EditorDocument, EditorPlateId } from "./editor-document";
import { fileExtension, MODEL_EXTENSIONS } from "./kinds";
import { type LibraryModel, readLibraryModel, sameLibraryAccess, watchLibraryAccess } from "./library";
import type { LoadedParts, Notice, Ready } from "./worker-side";

export interface IntakeSource {
  readonly id: number;
  readonly name: string;
  readonly file: Blob;
  readonly library?: LibraryModel;
}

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
  readonly #warnings = new Map<number, readonly Notice[]>();
  #retainedAccess = new AbortController();

  warnings(id: number) {
    return this.#warnings.get(id);
  }

  constructor(
    private readonly document: EditorDocument,
    private readonly signal: AbortSignal,
    private readonly load: (source: IntakeSource) => Promise<LoadedParts | undefined>,
    private readonly discard: (id: number) => void,
    private readonly accessLost: () => void,
  ) {}

  snapshot(document: DocumentSnapshot, baseline?: DocumentSnapshot) {
    const plates = baseline ? [...document.plates, ...baseline.plates] : document.plates;
    const ids = new Set(plates.flatMap(({ membership }) => membership.added.map(({ source }) => source)));
    return Array.from(this.#retained.values())
      .filter(({ id }) => ids.has(id))
      .sort((a, b) => a.id - b.id);
  }

  async restore(sources: readonly IntakeSource[]) {
    for (const source of sources) {
      if (source.library && !sameLibraryAccess(source.library)) return "library-access";
      const result = await this.load(source);
      if (this.signal.aborted || result?.status !== "ready") return "failed";
      if (source.library && !sameLibraryAccess(source.library)) return "library-access";
      this.#retain(source, result.warnings);
      this.#next = source.id;
    }
    return "ready";
  }

  async stage(to: EditorPlateId, input: File | LibraryModel, cancel: AbortSignal): Promise<PartStage> {
    const revision = this.document.untilEdited(to);
    if (!revision) return { status: "unplaced" };
    const signals = [this.signal, revision, cancel];
    const lifetime = input instanceof File ? undefined : input.runtime.sessionSignal;
    if (lifetime) signals.push(lifetime);
    const signal = AbortSignal.any(signals);
    const incoming = await this.#source(input, signal);
    return typeof incoming === "string" ? { status: incoming } : this.#stage(to, incoming, signal);
  }

  async #source(input: File | LibraryModel, signal: AbortSignal): Promise<IntakeSource | string> {
    const library = input instanceof File ? undefined : input;
    const name = input instanceof File ? input.name : input.saved.fileName;
    if (!compatible(name)) return "unsupported";
    const file = input instanceof File ? input : await readLibraryModel(input, signal);
    if (signal.aborted) return "discarded";
    if (typeof file === "string") return file;
    return { id: ++this.#next, name, file, ...(library && { library }) };
  }

  async #stage(to: EditorPlateId, source: IntakeSource, signal: AbortSignal): Promise<PartStage> {
    if (signal.aborted) return { status: "discarded" };
    const drop = () => this.discard(source.id);
    signal.addEventListener("abort", drop, { once: true });
    const result = await this.load(source);
    if (signal.aborted || result?.status !== "ready") {
      signal.removeEventListener("abort", drop);
      return { status: signal.aborted ? "discarded" : (result?.status ?? "failed") };
    }
    return {
      status: "ready",
      count: result.parts.length,
      warnings: [...result.warnings, ...result.notes],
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
        if (this.#retained.has(source.id)) this.#retain(source, result.warnings);
        return true;
      },
    };
  }

  #retain(source: IntakeSource, warnings: readonly Notice[]) {
    this.#retained.set(source.id, source);
    if (warnings.length) this.#warnings.set(source.id, warnings);
    if (source.library) watchLibraryAccess(source.library, this.#retainedAccess.signal, this.accessLost);
  }

  discardRetained(document: DocumentSnapshot) {
    const kept = new Set(this.snapshot(document).map(({ id }) => id));
    this.#retainedAccess.abort();
    this.#retainedAccess = new AbortController();
    for (const [id, source] of this.#retained) {
      if (kept.has(id)) {
        if (source.library) watchLibraryAccess(source.library, this.#retainedAccess.signal, this.accessLost);
      } else {
        this.#retained.delete(id);
        this.#warnings.delete(id);
        this.discard(id);
      }
    }
  }

  close() {
    this.#retainedAccess.abort();
    this.#retained.clear();
    this.#warnings.clear();
  }
}
