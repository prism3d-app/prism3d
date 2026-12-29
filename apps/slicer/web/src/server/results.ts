import type { BrowserRuntime } from "@prism3d/shared/runtime";
import type { JobAddress } from "./api";
import { profileKey } from "./choices";
import { ServerPreview } from "./preview";
import { type Active, idle, type Screen, type TerminalScreen } from "./state";
import type { Checksum, Job, Profile, ResultFile, Server } from "./wire";

/** The exact job/plate address and provenance; a display plate number is not an address. */
export interface CompletedSlice extends JobAddress {
  readonly number: number;
  readonly profile: Profile;
  readonly server: Server;
  readonly version: string;
  readonly inputChecksum?: Checksum;
  readonly expiresAt?: number;
  readonly result: ResultFile;
}

type Ready = { readonly target: CompletedSlice; readonly job: Job; readonly profileKey: string };

export class SliceResults {
  readonly #plates = new Map<number, Ready>();
  readonly #last = new Map<number, TerminalScreen>();
  selected: number | undefined;
  #expiryTimer: ReturnType<typeof setTimeout> | undefined;
  readonly preview: ServerPreview;

  constructor(
    runtime: BrowserRuntime,
    private readonly changed: () => void,
  ) {
    this.preview = new ServerPreview(runtime, changed);
  }

  screen(number: number | undefined, active: Screen) {
    if (number === undefined) return idle;
    return active.status !== "idle" && active.number === number ? active : (this.#last.get(number) ?? idle);
  }

  finish(screen: TerminalScreen) {
    this.#last.set(screen.number, screen);
  }

  accept(active: Active, job: Job) {
    if (job.state.status !== "sliced") return;
    const target: CompletedSlice = {
      ...active.address,
      number: active.number,
      profile: active.profile,
      server: job.server,
      version: job.version,
      ...(job.inputChecksum && { inputChecksum: job.inputChecksum }),
      ...(job.expiresAt !== undefined && { expiresAt: job.expiresAt }),
      result: job.state.result,
    };
    this.#plates.set(active.number, { target, job, profileKey: profileKey(active.profile) });
    this.watchExpiry();
    if (this.selected === active.number && this.preview.result) this.preview.close();
  }

  status(number: number, profile: string | undefined): "incomplete" | "expired" | "stale" | "ready" {
    const ready = this.#plates.get(number);
    if (!ready) return "incomplete";
    if (ready.target.expiresAt !== undefined && ready.target.expiresAt <= Date.now()) return "expired";
    return ready.profileKey === profile ? "ready" : "stale";
  }

  current(number: number, profile: string | undefined) {
    return this.status(number, profile) === "ready" ? this.#plates.get(number)?.target : undefined;
  }

  all(profile: string | undefined) {
    return [...this.#plates.keys()].sort((a, b) => a - b).flatMap((number) => this.current(number, profile) ?? []);
  }

  openPreview(target: CompletedSlice) {
    const ready = this.#plates.get(target.number);
    return ready && this.preview.open(target, ready.job, target.profile);
  }

  invalidate(number: number) {
    this.#plates.delete(number);
    this.#last.delete(number);
    this.changed();
  }

  clear() {
    this.#plates.clear();
    this.#last.clear();
    this.stop();
  }

  stop() {
    clearTimeout(this.#expiryTimer);
  }

  watchExpiry() {
    this.stop();
    const now = Date.now();
    let next = Number.POSITIVE_INFINITY;
    for (const { target } of this.#plates.values()) {
      if (target.expiresAt !== undefined && target.expiresAt > now) next = Math.min(next, target.expiresAt);
    }
    if (!Number.isFinite(next)) return;
    this.#expiryTimer = setTimeout(
      () => {
        this.watchExpiry();
        this.changed();
      },
      Math.min(next - now, 2_147_483_647),
    ); // Largest delay representable by browser timers.
  }
}
