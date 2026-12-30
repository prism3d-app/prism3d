import type { SavedRevision } from "@prism3d/shared/library";
import type { BrowserRuntime, OpenWork } from "@prism3d/shared/runtime";
import { type EditableSnapshot, type ModelWorker, OpenModel, type Source } from "./open-model";

/** The runtime owns the session, including while it is reading. The page can leave a ready session running. */
export class ModelReader {
  constructor(
    private readonly work: OpenWork,
    private readonly kernelBase?: string,
  ) {}

  get current() {
    return this.work.find((session): session is OpenModel => session instanceof OpenModel);
  }

  open(name: string, file: Source, start?: () => ModelWorker) {
    return this.#replace(() => new OpenModel(name, file, start, this.kernelBase));
  }

  openLibrary(runtime: BrowserRuntime, saved: SavedRevision) {
    return this.open(saved.fileName, { saved: Object.freeze({ ...saved }), runtime, session: runtime.session });
  }

  reopen(snapshot: EditableSnapshot, start?: () => ModelWorker) {
    return this.#replace(() => new OpenModel(snapshot.name, snapshot.source, start, this.kernelBase, snapshot));
  }

  #replace(start: () => OpenModel) {
    this.cancel();
    const session = start();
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
