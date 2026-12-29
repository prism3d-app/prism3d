import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { type JobAddress, jobStatus } from "./api";
import type { Job } from "./wire";

type Update = { readonly job: Job } | { readonly status: "missing" | "offline" };

/** Observe only one exact private job while the editor is visible. */
export class JobWatch {
  #stop: (() => void) | undefined;

  watch(runtime: BrowserRuntime, address: JobAddress, accept: (update: Update) => void) {
    this.stop();
    const watch = runtime.watch(jobStatus(address), (value) => {
      if (value.status === "loading") return;
      const answer = value.status === "ready" ? value.data : undefined;
      const update: Update =
        answer?.status === "job"
          ? { job: answer.job }
          : { status: answer?.code === "not_found" ? "missing" : "offline" };
      // Watch may report a cached answer before returning its subscription.
      queueMicrotask(() => {
        if (this.#stop === watch.unsubscribe) accept(update);
      });
    });
    this.#stop = watch.unsubscribe;
  }

  stop() {
    this.#stop?.();
    this.#stop = undefined;
  }
}
