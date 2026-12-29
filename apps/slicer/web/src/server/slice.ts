import type { BrowserRuntime, Session } from "@prism3d/shared/runtime";
import type { OpenModel } from "../open/open-model";
import { cancel, downloadPath, type JobAddress, profiles, submit } from "./api";
import { Choices } from "./choices";
import { JobWatch } from "./job-watch";
import { ServerPreview } from "./preview";
import { type Job, jobInProgress, newId, type Profile, type Source } from "./wire";

type Watch = { unsubscribe(): void };
type Draft = { readonly number: number; readonly profile: Profile };
type Active = Draft & { readonly address: JobAddress };
type Screen =
  | { readonly status: "idle" }
  | ({ readonly status: "confirm" } & Draft)
  | ({ readonly status: "preparing" } & Draft)
  | ({ readonly status: "tracking"; readonly job?: Job; readonly offline?: true } & Active)
  | { readonly status: "failed"; readonly number: number; readonly code: string };
const sessions = new WeakMap<OpenModel, ServerSlice>();

export function serverSliceFor(runtime: BrowserRuntime, model: OpenModel) {
  const previous = sessions.get(model);
  if (previous && previous.runtime === runtime) return previous;
  const slice = new ServerSlice(runtime, model);
  sessions.set(model, slice);
  return slice;
}

/** One foreground slice at a time for the open model, even if the page disconnects. */
export class ServerSlice {
  #session: Session | null = null;
  #catalog: Watch | undefined;
  readonly #poll = new JobWatch();
  #update: (() => void) | undefined;
  #operation: AbortController | undefined;
  #device: string | undefined;
  readonly choices = new Choices();
  #screen: Screen = { status: "idle" };
  readonly #preview: ServerPreview;
  #cancelling = false;

  constructor(
    readonly runtime: BrowserRuntime,
    private readonly model: Pick<OpenModel, "library" | "preparePlate">,
  ) {
    this.#preview = new ServerPreview(runtime, () => this.#changed());
  }

  get screen() {
    return this.#screen;
  }

  get preview() {
    return this.#preview.result;
  }

  get cancelling() {
    return this.#cancelling;
  }

  get busy() {
    const screen = this.screen;
    return (
      screen.status === "confirm" ||
      screen.status === "preparing" ||
      (screen.status === "tracking" && (!screen.job || jobInProgress(screen.job)))
    );
  }

  get download() {
    const base = this.runtime.apiBase("slicer");
    const screen = this.#screen;
    return base && this.#sameSession() && screen.status === "tracking" && screen.job?.state.status === "sliced"
      ? base + downloadPath(screen.address)
      : undefined;
  }

  attach(update: () => void) {
    this.#update = update;
    this.#sessionChanged();
    this.#catalog = this.runtime.watch(profiles, (value) => {
      this.#sessionChanged();
      this.choices.replace(value.status === "ready" ? value.data : []);
      this.#changed();
    });
    this.#resumePolling();
  }

  detach() {
    this.#update = undefined;
    this.#catalog?.unsubscribe();
    this.#catalog = undefined;
    this.#poll.stop();
    this.#operation?.abort();
    this.#operation = undefined;
    if (this.#screen.status === "confirm" || this.#screen.status === "preparing") this.#screen = { status: "idle" };
    this.#preview.close();
  }

  #sessionChanged() {
    const session = this.runtime.session;
    if (this.#session === session) return;
    this.#session = session;
    this.#poll.stop();
    this.#operation?.abort();
    this.#operation = undefined;
    this.#device = undefined;
    this.choices.replace([]);
    this.#screen = { status: "idle" };
    this.#preview.close();
  }

  #sameSession() {
    return this.#session !== null && this.runtime.session === this.#session;
  }

  #changed = () => this.#update?.();

  choose(index: number) {
    if (this.busy) return;
    this.choices.choose(index);
    this.#changed();
  }

  confirm(number: number) {
    const profile = this.choices.selected;
    if (this.busy || !profile || !this.#sameSession()) return;
    this.#screen = { status: "confirm", number, profile };
    this.#changed();
  }

  dismiss() {
    if (this.#screen.status !== "confirm") return;
    this.#screen = { status: "idle" };
    this.#changed();
  }

  #source(): Source {
    const saved = this.model.library?.saved;
    if (saved) return { library: { project: saved.projectId, file: saved.fileId, revision: saved.revisionId } };
    this.#device ??= newId();
    return { device: this.#device };
  }

  async start(number: number) {
    const screen = this.#screen;
    if (screen.status !== "confirm" || screen.number !== number || !this.#sameSession()) return;
    if (!this.choices.entries.includes(screen.profile)) return this.#fail(number, "profile_changed");
    const operation = new AbortController();
    this.#operation = operation;
    this.#screen = { ...screen, status: "preparing" };
    this.#changed();
    try {
      await this.#prepareAndSubmit(screen, operation);
    } catch {
      if (!this.#owns(operation)) return;
      // A lost response is not evidence the upload failed. Look up this exact ID and never resend automatically.
      if (this.#screen.status === "preparing") return this.#fail(number, "unsupported");
    } finally {
      if (this.#operation === operation) this.#operation = undefined;
    }
    this.#resumePolling();
  }

  async #prepareAndSubmit(draft: Draft, operation: AbortController) {
    const { number, profile } = draft;
    const prepared = await this.model.preparePlate(number);
    if (!this.#owns(operation)) return;
    if (prepared?.status !== "ready") return this.#fail(number, prepared?.status ?? "unsupported");
    const address = { id: newId(), plate: newId() };
    const active = { number, address, profile };
    this.#screen = { ...active, status: "tracking" };
    this.#changed();
    const answer = await this.runtime.mutate(submit, {
      ...address,
      source: this.#source(),
      profile,
      encoding: prepared.encoding,
      file: prepared.file,
      signal: operation.signal,
    });
    if (!this.#owns(operation)) return;
    if (answer.status === "job") this.#received(active, answer.job);
    else if (answer.code !== "invalid_reply") this.#fail(number, answer.code);
  }

  #owns(operation: AbortController) {
    return this.#operation === operation && !operation.signal.aborted && this.#sameSession();
  }

  #fail(number: number, code: string) {
    this.#screen = { status: "failed", number, code };
    this.#changed();
  }

  #received(active: Active, job: Job) {
    if (job.server !== active.profile.server) {
      this.#poll.stop();
      return this.#fail(active.number, "invalid_reply");
    }
    this.#screen = { number: active.number, address: active.address, profile: active.profile, status: "tracking", job };
    if (!jobInProgress(job)) this.#poll.stop();
    this.#changed();
  }

  #resumePolling() {
    const screen = this.#screen;
    if (screen.status !== "tracking" || (screen.job && !jobInProgress(screen.job))) return;
    this.#poll.watch(this.runtime, screen.address, (update) => {
      const latest = this.#screen;
      if (!this.#sameSession() || latest.status !== "tracking" || latest.address !== screen.address) return;
      if ("job" in update) return this.#received(latest, update.job);
      if (update.status === "missing") {
        this.#poll.stop();
        return this.#fail(latest.number, "not_found");
      }
      this.#screen = { ...latest, offline: true };
      this.#changed();
    });
  }

  async cancel() {
    const screen = this.#screen;
    if (screen.status !== "tracking" || !screen.job || !jobInProgress(screen.job) || this.#cancelling) return;
    this.#cancelling = true;
    this.#changed();
    try {
      const answer = await this.runtime.mutate(cancel, { ...screen.address, attempt: screen.job.attempt });
      const now = this.#screen;
      if (answer.status === "job" && this.#sameSession() && now === screen) this.#received(screen, answer.job);
    } catch {
      // Polling can still tell whether the cancellation took effect.
    } finally {
      this.#cancelling = false;
      this.#changed();
    }
  }

  openPreview() {
    const screen = this.#screen;
    if (this.#sameSession() && screen.status === "tracking" && screen.job) {
      return this.#preview.open(screen.address, screen.job, screen.profile);
    }
    return undefined;
  }

  closePreview() {
    this.#preview.close();
  }
}
