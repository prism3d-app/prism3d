import type { SavedRevision } from "@prism3d/shared/library";
import type { BrowserRuntime, Session } from "@prism3d/shared/runtime";
import { currentLibraryRevision, type ReadyLibrarySave } from "../../open/library-save";
import type { OpenModel } from "../../open/open-model";

export type SaveTag = "projects-save-revision" | "projects-save-file";
export type SaveForm = HTMLElement & { save(): Promise<void>; cancel(): void };
type Receipt = SavedRevision & { readonly file: Blob };

/** Keep the Projects retry receipt and the identity of every handed-off blob with the open document. */
export class LibrarySavePublication {
  #finished: (() => void) | undefined;
  readonly #payloads = new WeakMap<Blob, ReadyLibrarySave>();

  constructor(readonly form: SaveForm) {
    form.addEventListener("projects-save-cancel", this.#finish);
    form.addEventListener("projects-file-saved", (event) => {
      const { file, ...saved } = (event as CustomEvent<Receipt>).detail;
      this.#payloads.get(file)?.accept(saved, file);
      this.#payloads.delete(file);
      this.#finish();
    });
  }

  use(runtime: BrowserRuntime, approve: () => Promise<ReadyLibrarySave | undefined>, finished: () => void) {
    this.#finished = finished;
    Object.assign(this.form, {
      runtime,
      give: async () => {
        const ready = await approve();
        if (!ready) return;
        const file = await ready.give();
        if (file) this.#payloads.set(file, ready);
        return file;
      },
    });
  }

  #finish = () => {
    const finished = this.#finished;
    this.#finished = undefined;
    finished?.();
  };
}

interface Publication {
  readonly session: Session | null;
  readonly key: string;
  readonly placed: Promise<LibrarySavePublication | undefined>;
}
const publications = new WeakMap<OpenModel, Publication>();

export function placeLibrarySave(runtime: BrowserRuntime, model: OpenModel, tag: SaveTag) {
  const key = JSON.stringify([tag, currentLibraryRevision(model, runtime)?.revisionId]);
  const prior = publications.get(model);
  if (prior?.key === key && prior.session === runtime.session) return prior.placed;
  const session = runtime.session;
  const placed = runtime.place("projects", tag).then(
    (form) => new LibrarySavePublication(form as SaveForm),
    () => {
      if (publications.get(model)?.placed === placed) publications.delete(model);
      return undefined;
    },
  );
  publications.set(model, { key, session, placed });
  return placed;
}
