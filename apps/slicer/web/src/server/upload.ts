import type { BrowserRuntime } from "@prism3d/shared/runtime";
import type { OpenModel } from "../open/open-model";
import { submit } from "./api";
import { profileVolume } from "./choices";
import type { Active, Draft } from "./state";
import { newId, type Source } from "./wire";

/** Prepare just the consented plate. Device uploads share one source for this open model and session. */
export class PlateUpload {
  #device: string | undefined;

  constructor(
    private readonly runtime: BrowserRuntime,
    private readonly model: Pick<OpenModel, "library" | "preparePlate">,
  ) {}

  reset() {
    this.#device = undefined;
  }

  #source(): Source {
    const saved = this.model.library?.saved;
    if (saved) return { library: { project: saved.projectId, file: saved.fileId, revision: saved.revisionId } };
    this.#device ??= newId();
    return { device: this.#device };
  }

  async send(draft: Draft, signal: AbortSignal, tracking: (active: Active) => void) {
    const prepared = await this.model.preparePlate(draft.editorPlate, signal, profileVolume(draft.profile));
    signal.throwIfAborted();
    if (prepared?.status !== "ready") return { status: "refused" as const, code: prepared?.status ?? "unsupported" };
    const address = { id: newId(), plate: newId() };
    const active = { ...draft, address };
    tracking(active);
    const result = await this.runtime.mutate(submit, {
      ...address,
      source: this.#source(),
      profile: draft.profile,
      encoding: prepared.encoding,
      file: prepared.file,
      signal,
    });
    return result.status === "job" ? { ...result, active } : result;
  }
}
