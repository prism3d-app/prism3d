import type { BrowserRuntime, Session } from "@prism3d/shared/runtime";
import type { EditorPlateId } from "../open/editor-document";
import type { OpenModel } from "../open/open-model";
import { cancel, type JobAddress, profiles } from "./api";
import { Choices, profileKey, profileVolume } from "./choices";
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
    private readonly model: Pick<OpenModel, "library" | "plates" | "preparePlate">,
    private readonly lifetime?: AbortSignal,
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

  invalidate(plate: EditorPlateId) {
    if (this.#foreground.status !== "idle" && this.#foreground.editorPlate === plate) {
      this.#stopPending();
      this.#foreground = flow.idle;
    }
    this.#results.invalidate(plate);
  }

  plateScreen(plate: EditorPlateId | undefined): flow.Screen {
    if (!this.#sameSession()) return flow.idle;
    const screen = this.#results.screen(plate, this.#foreground);
    if (screen.status === "failed" && screen.code === "outside-volume") {
      const profile = this.choices.selected;
      if (!profile || !profileVolume(profile)) return flow.idle;
    }
    return screen;
  }

  selectPlate(plate: EditorPlateId | undefined) {
    if (this.#results.selected === plate) return;
    this.#results.selected = plate;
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
    const plate = this.#results.selected;
    return plate === undefined ? undefined : this.completed(plate);
  }

  resultStatus(plate: EditorPlateId) {
    return this.#sameSession() ? this.#results.status(plate, this.choices.selectedKey) : "incomplete";
  }

  completed(): readonly CompletedSlice[];
  completed(plate: EditorPlateId): CompletedSlice | undefined;
  completed(plate?: EditorPlateId): readonly CompletedSlice[] | CompletedSlice | undefined {
    const profile = this.#sameSession() ? this.choices.selectedKey : undefined;
    return plate === undefined ? this.#results.all(profile) : this.#results.current(plate, profile);
  }

  attach(update: () => void) {
    if (this.lifetime?.aborted) return;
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
    if (this.lifetime?.aborted) this.#sessionChanged(null);
  }

  #stopPending() {
    this.#poll.stop();
    this.#operation?.abort();
    this.#operation = undefined;
  }

  #sessionChanged(next = this.runtime.session) {
    if (this.#session === next) return;
    this.#session = next;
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

  #changed = () => (this.#results.preview.result && !this.selectedResult ? this.closePreview() : this.#update?.());

  choose(index: number) {
    if (this.busy) return;
    this.choices.choose(index);
    this.#changed();
  }

  confirm(editorPlate: EditorPlateId) {
    const profile = this.choices.selected;
    if (this.busy || !profile || !this.#sameSession() || this.#results.selected !== editorPlate) return;
    const number = this.model.plates.find(({ id }) => id === editorPlate)?.sourceNumber;
    if (number == null) return;
    this.#foreground = { status: "confirm", editorPlate, number, profile };
    this.closePreview();
  }

  dismiss() {
    if (this.#foreground.status !== "confirm") return;
    this.#foreground = flow.idle;
    this.#changed();
  }

  async start(editorPlate: EditorPlateId) {
    const screen = this.#foreground;
    if (screen.status !== "confirm" || screen.editorPlate !== editorPlate || !this.#sameSession()) return;
    if (this.choices.selectedKey !== profileKey(screen.profile)) return this.#fail(editorPlate, "profile_changed");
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
        if (this.choices.selectedKey !== profileKey(screen.profile)) {
          this.#fail(screen.editorPlate, "profile_changed");
          throw new Error("The slice profile changed during preparation");
        }
        this.#foreground = { ...active, status: "tracking" };
        this.#changed();
      })
      .catch(() => undefined);
    if (!current()) return;
    if (answer?.status === "job") this.#received(answer.active, answer.job);
    else if (answer?.status === "refused" && answer.code !== "invalid_reply")
      this.#fail(screen.editorPlate, answer.code);
    // If the reply was lost after uploading, poll the same tracking address; never upload it again.
    else if (this.#foreground.status === "preparing") this.#fail(screen.editorPlate, "unsupported");
  }

  #fail(editorPlate: EditorPlateId, code: string) {
    this.#finish({ status: "failed", editorPlate, code });
  }

  #finish(screen: flow.TerminalScreen) {
    this.#poll.stop();
    this.#foreground = flow.idle;
    this.#results.finish(screen);
    this.#changed();
  }

  #received(active: flow.Active, job: Job) {
    if (job.server !== active.profile.server || job.version !== active.profile.version) {
      return this.#fail(active.editorPlate, "invalid_reply");
    }
    const { editorPlate, number, address, profile } = active;
    const screen = { editorPlate, number, address, profile, status: "tracking" as const, job };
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
      if (update.status === "missing") return this.#fail(latest.editorPlate, "not_found");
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
