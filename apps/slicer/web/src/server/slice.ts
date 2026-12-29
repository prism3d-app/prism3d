import type { BrowserRuntime, Session } from "@prism3d/shared/runtime";
import type { OpenModel } from "../open/open-model";
import { cancel, type JobAddress, profiles } from "./api";
import { Choices, profileKey } from "./choices";
import { JobWatch } from "./job-watch";
import { type CompletedSlice, SliceResults } from "./results";
import * as flow from "./state";
import { PlateUpload } from "./upload";
import { type Job, jobInProgress } from "./wire";
/** One foreground slice at a time for the open model, even if the page disconnects. */
export class ServerSlice {
  #session: Session | null = null;
  #catalog: { unsubscribe(): void } | undefined;
  readonly #poll = new JobWatch();
  #update: (() => void) | undefined;
  #operation: AbortController | undefined;
  readonly #upload: PlateUpload;
  readonly choices = new Choices();
  #foreground: flow.Screen = flow.idle;
  readonly #results: SliceResults;
  #cancelling: JobAddress | undefined;

  constructor(
    readonly runtime: BrowserRuntime,
    model: Pick<OpenModel, "library" | "preparePlate">,
  ) {
    this.#upload = new PlateUpload(runtime, model);
    this.#results = new SliceResults(runtime, this.#changed);
  }

  get screen() {
    return this.plateScreen(this.#results.selected);
  }

  get foreground() {
    return this.#sameSession() ? this.#foreground : flow.idle;
  }

  invalidate(number: number) {
    if (this.#foreground.status !== "idle" && this.#foreground.number === number) {
      this.#stopPending();
      this.#foreground = flow.idle;
    }
    this.#results.invalidate(number);
  }

  plateScreen(number: number | undefined): flow.Screen {
    return this.#sameSession() ? this.#results.screen(number, this.#foreground) : flow.idle;
  }

  selectPlate(number: number | undefined) {
    if (this.#results.selected === number) return;
    this.#results.selected = number;
    if (this.#foreground.status === "confirm") this.#foreground = flow.idle;
    this.closePreview();
  }

  get preview() {
    return this.selectedResult ? this.#results.preview.result : undefined;
  }

  get cancelling() {
    return this.#cancelling !== undefined;
  }

  get busy() {
    return this.cancelling || this.foreground.status !== "idle";
  }

  get selectedResult() {
    const number = this.#results.selected;
    return number === undefined ? undefined : this.completed(number);
  }

  resultStatus(number: number) {
    return this.#sameSession() ? this.#results.status(number, this.choices.selectedKey) : "incomplete";
  }

  completed(): readonly CompletedSlice[];
  completed(number: number): CompletedSlice | undefined;
  completed(number?: number): readonly CompletedSlice[] | CompletedSlice | undefined {
    const profile = this.#sameSession() ? this.choices.selectedKey : undefined;
    return number === undefined ? this.#results.all(profile) : this.#results.current(number, profile);
  }

  attach(update: () => void) {
    this.#catalog?.unsubscribe();
    this.#update = update;
    this.#sessionChanged();
    this.#catalog = this.runtime.watch(profiles, (value) => {
      this.#sessionChanged();
      if (value.status !== "loading") this.choices.replace(value.status === "ready" ? value.data : []);
      this.#changed();
    });
    this.#results.watchExpiry();
    this.#resumePolling();
  }

  detach() {
    this.#update = undefined;
    this.#catalog?.unsubscribe();
    this.#catalog = undefined;
    this.#stopPending();
    if (this.#foreground.status === "confirm" || this.#foreground.status === "preparing") this.#foreground = flow.idle;
    this.#results.stop();
    this.closePreview();
  }

  #stopPending() {
    this.#poll.stop();
    this.#operation?.abort();
    this.#operation = undefined;
  }

  #sessionChanged() {
    if (this.#session === this.runtime.session) return;
    this.#session = this.runtime.session;
    this.#stopPending();
    this.#upload.reset();
    this.#cancelling = undefined;
    this.choices.reset();
    this.#foreground = flow.idle;
    this.#results.clear();
    this.closePreview();
  }

  #sameSession() {
    return this.#session !== null && this.runtime.session === this.#session;
  }

  #changed = () => {
    if (this.#results.preview.result && !this.selectedResult) this.closePreview();
    else this.#update?.();
  };

  choose(index: number) {
    if (this.busy) return;
    this.choices.choose(index);
    this.#changed();
  }

  confirm(number: number) {
    const profile = this.choices.selected;
    if (this.busy || !profile || !this.#sameSession() || this.#results.selected !== number) return;
    this.#foreground = { status: "confirm", number, profile };
    this.closePreview();
  }

  dismiss() {
    if (this.#foreground.status !== "confirm") return;
    this.#foreground = flow.idle;
    this.#changed();
  }

  async start(number: number) {
    const screen = flow.confirmation(this.#foreground, number);
    if (!screen || !this.#sameSession()) return;
    if (this.choices.selectedKey !== profileKey(screen.profile)) return this.#fail(number, "profile_changed");
    const operation = new AbortController();
    this.#operation = operation;
    this.#foreground = { ...screen, status: "preparing" };
    this.#changed();
    await this.#send(screen, operation);
    if (this.#operation !== operation) return;
    this.#operation = undefined;
    this.#resumePolling();
  }

  async #send(screen: flow.Draft, operation: AbortController) {
    const current = () => this.#operation === operation && !operation.signal.aborted && this.#sameSession();
    const answer = await this.#upload
      .send(screen, operation.signal, (active) => {
        if (!current()) throw new Error("The slice no longer belongs to this session");
        this.#foreground = { ...active, status: "tracking" };
        this.#changed();
      })
      .catch(() => undefined);
    if (!current()) return;
    if (answer?.status === "job") this.#received(answer.active, answer.job);
    else if (answer?.status === "refused" && answer.code !== "invalid_reply") this.#fail(screen.number, answer.code);
    // If the reply was lost after uploading, poll the same tracking address; never upload it again.
    else if (this.#foreground.status === "preparing") this.#fail(screen.number, "unsupported");
  }

  #fail(number: number, code: string) {
    this.#finish({ status: "failed", number, code });
  }

  #finish(screen: flow.TerminalScreen) {
    this.#poll.stop();
    this.#foreground = flow.idle;
    this.#results.finish(screen);
    this.#changed();
  }

  #received(active: flow.Active, job: Job) {
    if (job.server !== active.profile.server || job.version !== active.profile.version) {
      return this.#fail(active.number, "invalid_reply");
    }
    const { number, address, profile } = active;
    const screen = { number, address, profile, status: "tracking" as const, job };
    this.#results.accept(active, job);
    if (!jobInProgress(job)) return this.#finish(screen);
    this.#foreground = screen;
    this.#changed();
  }

  #resumePolling() {
    const screen = this.#foreground;
    if (!flow.needsStatus(screen)) return;
    this.#poll.watch(this.runtime, screen.address, (update) => {
      const latest = flow.tracking(this.foreground, screen.address);
      if (!latest) return;
      if ("job" in update) return this.#received(latest, update.job);
      if (update.status === "missing") return this.#fail(latest.number, "not_found");
      this.#foreground = { ...latest, offline: true };
      this.#changed();
    });
  }

  async cancel() {
    const active = flow.cancellation(this.foreground);
    if (!active || this.#cancelling) return;
    const address = active.address;
    this.#cancelling = address;
    this.#changed();
    try {
      const answer = await this.runtime.mutate(cancel, { ...address, attempt: active.attempt });
      const latest = flow.tracking(this.foreground, address);
      if (answer.status === "job" && latest) this.#received(latest, answer.job);
    } catch {
      // Polling can still tell whether the cancellation took effect.
    } finally {
      if (this.#cancelling === address) {
        this.#cancelling = undefined;
        this.#changed();
      }
    }
  }

  openPreview() {
    const target = this.selectedResult;
    return target && this.#results.openPreview(target);
  }

  closePreview() {
    this.#results.preview.close();
  }
}
