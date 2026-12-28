const openDelayMs = 225;
const closeDelayMs = 150;

/** Mouse previews are temporary and share one timer; activation stays with each disclosure. */
export class GroupHover {
  #timer: ReturnType<typeof setTimeout> | undefined;
  outside = false;

  cancel() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** Activation replaces a preview that has not opened yet, but not the dismissal of one left behind. */
  cancelOpen() {
    if (!this.outside) this.cancel();
  }

  reset() {
    this.cancel();
    this.outside = false;
  }

  /** Entering any group keeps the previews above it open, so its row does not move under the pointer. */
  enter = (event: PointerEvent) => {
    if (event.pointerType === "mouse") this.reset();
  };

  open(show: () => void) {
    this.#after(openDelayMs, show);
  }

  leave(close: () => void) {
    this.outside = true;
    this.#after(closeDelayMs, close);
  }

  #after(delay: number, action: () => void) {
    this.cancel();
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      action();
    }, delay);
  }
}
