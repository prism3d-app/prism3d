import type { SavedRevision } from "@prism3d/shared/library";
import type { BrowserRuntime, OpenWork } from "@prism3d/shared/runtime";
import { capturedSnapshot, type EditableSnapshot, type Source } from "./editable-snapshot";
import { restoreLibraryCheckpoint } from "./library-save";
import { OpenModel } from "./open-model";
import type { ModelWorker } from "./worker-port";

const openingSessions = new WeakMap<OpenModel, AbortSignal>();

/** Open work can outlive a session change; a persistent draft must not borrow the new session. */
export function openedInSession(model: OpenModel, signal: AbortSignal) {
  return !signal.aborted && openingSessions.get(model) === signal;
}

/** The runtime owns the session, including while it is reading. The page can leave a ready session running. */
export class ModelReader {
  static forRuntime(runtime: BrowserRuntime, kernelBase?: string) {
    return new ModelReader(runtime.openWork, kernelBase, () => runtime.sessionSignal);
  }

  constructor(
    private readonly work: OpenWork,
    private readonly kernelBase?: string,
    private readonly sessionSignal?: () => AbortSignal | null,
  ) {}

  get current() {
    return this.work.find((session): session is OpenModel => session instanceof OpenModel);
  }

  open(name: string, file: Source, start?: () => ModelWorker) {
    return this.#replace(() => new OpenModel(name, file, start, this.kernelBase));
  }

  openLibrary(runtime: BrowserRuntime, saved: SavedRevision, readOnly = false) {
    return this.open(saved.fileName, {
      saved: Object.freeze({ ...saved }),
      runtime,
      session: runtime.session,
      ...(readOnly && { readOnlyOnOpen: true }),
    });
  }

  reopen(snapshot: EditableSnapshot, start?: () => ModelWorker) {
    const { name, source, scope, baseline } = capturedSnapshot(snapshot, this.work);
    return this.#replace(() => {
      const model = new OpenModel(name, source, start, this.kernelBase, snapshot);
      if (baseline && scope?.base) restoreLibraryCheckpoint(model, scope.base);
      return model;
    });
  }

  #replace(start: () => OpenModel) {
    this.cancel();
    const signal = this.sessionSignal?.();
    const session = start();
    if (signal) openingSessions.set(session, signal);
    this.work.hold(session);
    return session;
  }

  cancel() {
    const session = this.current;
    if (session) this.work.close(session);
  }

  leave() {
    const session = this.current;
    if (session && !session.ready) this.work.close(session);
  }
}
