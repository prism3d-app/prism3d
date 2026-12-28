import type { ReactiveController, ReactiveControllerHost } from "lit";

/** How long a rebuild may take before the editor says something about it, in milliseconds. */
const SLOW = 1000;

/** Tells a rebuild that takes long from one that is done at once. */
export class SlowBuild implements ReactiveController {
  #isSlow = false;
  #waiting: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly host: ReactiveControllerHost) {
    host.addController(this);
  }

  /** Whether to say so now. The host is updated when that changes. */
  isSlow(isBuilding: boolean) {
    if (!isBuilding) this.#reset();
    else this.#waiting ??= setTimeout(this.#wait, SLOW);
    return this.#isSlow;
  }

  hostDisconnected() {
    this.#reset();
  }

  #wait = () => {
    this.#isSlow = true;
    this.host.requestUpdate();
  };

  #reset() {
    clearTimeout(this.#waiting);
    this.#waiting = undefined;
    this.#isSlow = false;
  }
}
