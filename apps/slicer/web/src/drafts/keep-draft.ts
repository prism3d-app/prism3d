import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { currentLibraryRevision } from "../open/library-save";
import type { OpenModel } from "../open/open-model";
import {
  captureDraft,
  type Draft,
  type DraftAccess,
  type DraftInfo,
  draftIsCurrent,
  personalDraftAccess,
} from "./draft";
import type { DraftStore } from "./indexed-drafts";

export type DraftStatus = "writing" | "kept" | "temporary" | "full" | "unavailable";
const keepers = new WeakMap<OpenModel, KeepDraft>();

export function draftKeeper(model: OpenModel) {
  return keepers.get(model);
}

/** Follow the model, not the page: work can stay open while another Workspace page is showing. */
export function keepDraft(runtime: BrowserRuntime, model: OpenModel, store: DraftStore, target: Window) {
  const prior = keepers.get(model);
  if (prior) return prior;
  const keeper = new KeepDraft(model, store, target, personalDraftAccess(runtime));
  keepers.set(model, keeper);
  keeper.observe();
  return keeper;
}

type Pending = Draft | "clear";

class KeepDraft {
  status: DraftStatus | undefined;
  #kept: DraftInfo | undefined;
  #pending: Pending | undefined;
  #running = false;
  #warns = false;
  #edit: object | undefined;
  #editedAt = 0;
  #base: string | undefined;
  #dirty = false;
  #id: string | undefined;

  constructor(
    private readonly model: OpenModel,
    private readonly store: DraftStore,
    private readonly target: Window,
    private readonly access: DraftAccess | undefined,
  ) {
    const stop = model.subscribe(this.observe);
    const lifetime = access ? AbortSignal.any([model.signal, access.signal]) : model.signal;
    lifetime.addEventListener(
      "abort",
      () => {
        stop();
        this.#warn(false);
      },
      { once: true },
    );
  }

  /** Reopening is not an edit: do not extend the draft's lifetime. */
  adopt(info: DraftInfo) {
    this.#id = info.id;
    this.#kept = info;
  }

  get canLeave() {
    return (
      !this.model.history.discard || (this.status === "kept" && !!this.#kept && draftIsCurrent(this.#kept, Date.now()))
    );
  }

  observe = () => {
    const { model, access } = this;
    if (model.shown.status !== "ready" || model.signal.aborted) return;
    const dirty = model.history.discard;
    const edit = model.editStamp;
    const base = access && currentLibraryRevision(model, access.runtime)?.revisionId;
    const first = !this.#edit;
    if (!this.#track(edit, dirty, base)) return;
    if (first && this.#kept) return this.#acceptOpen(dirty);
    this.#afterChange(dirty, access);
  };

  #track(edit: object, dirty: boolean, base: string | undefined) {
    if (this.#edit === edit && this.#dirty === dirty && this.#base === base) return false;
    if (this.#edit !== edit) this.#editedAt = Date.now();
    this.#edit = edit;
    this.#base = base;
    this.#dirty = dirty;
    return true;
  }

  #afterChange(dirty: boolean, access: DraftAccess | undefined) {
    if (!dirty) {
      if (this.#running || this.#kept) this.#queue("clear");
      else this.#show(undefined);
      return;
    }
    if (!access) return this.#show("temporary");
    this.#capture(access);
  }

  #acceptOpen(dirty: boolean) {
    if (dirty) return this.#show("kept");
    // A read-only conflict opened the saved base instead. Its next edit must not overwrite the draft.
    this.#kept = undefined;
    this.#id = undefined;
  }

  #capture(access: DraftAccess) {
    this.#id ??= crypto.randomUUID();
    const start = captureDraft(access, this.model, {
      id: this.#id,
      stamp: crypto.randomUUID(),
      editedAt: this.#editedAt,
    });
    if (start.status === "ready") this.#queue(start.draft);
    else {
      this.#pending = undefined;
      this.#show(start.status === "too-large" ? "full" : "unavailable");
    }
  }

  #queue(next: Pending) {
    this.#pending = next;
    this.#show("writing");
    if (!this.#running && this.access) void this.#drain(this.access);
  }

  async #drain(access: DraftAccess) {
    this.#running = true;
    while (this.#pending && access.current()) {
      const next = this.#pending;
      this.#pending = undefined;
      const status = await this.#write(access, next).catch(() => "unavailable" as const);
      if (!this.#pending && this.status === "writing" && access.current()) this.#show(status);
    }
    this.#running = false;
  }

  async #write(access: DraftAccess, next: Pending): Promise<DraftStatus | undefined> {
    if (next === "clear") {
      const kept = this.#kept;
      if (kept) await this.store.discard(access, kept.id, kept.stamp);
      this.#kept = undefined;
      return undefined;
    }
    // A newer tab or an expired draft may take away our stamp. Keep a separate copy, never replace theirs.
    let writing = { ...next, info: { ...next.info, id: this.#id ?? next.info.id } };
    let status = await this.store.put(access, writing, this.#kept?.stamp);
    if (status === "stale" && access.current()) {
      writing = { ...writing, info: { ...writing.info, id: crypto.randomUUID() } };
      status = await this.store.put(access, writing);
    }
    if (status !== "saved") return status === "full" ? "full" : "unavailable";
    this.#kept = writing.info;
    this.#id = writing.info.id;
    return "kept";
  }

  #show(status: DraftStatus | undefined) {
    this.#warn(!this.model.signal.aborted && (this.#dirty || status === "writing"));
    if (status === this.status) return;
    this.status = status;
    this.model.editingChanged();
  }

  #warn(warns: boolean) {
    if (warns === this.#warns) return;
    this.#warns = warns;
    if (warns) this.target.addEventListener("beforeunload", this.#beforeUnload);
    else this.target.removeEventListener("beforeunload", this.#beforeUnload);
  }

  #beforeUnload = (event: BeforeUnloadEvent) => {
    if (this.status !== "writing" && this.canLeave) return;
    event.preventDefault();
    event.returnValue = "";
  };
}
