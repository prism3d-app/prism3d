const workspaceOpenDelayMs = 225;
const workspaceCloseDelayMs = 150;

export const delayedGroup = "workspace";

/** Workspace mouse previews are temporary; activation stays with the disclosure. */
export class GroupHover {
  #timer: ReturnType<typeof setTimeout> | undefined;
  outside = false;

  cancel() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  reset() {
    this.cancel();
    this.outside = false;
  }

  enter(event: PointerEvent) {
    if (event.pointerType === "mouse") this.reset();
  }

  open(show: () => void) {
    this.#after(workspaceOpenDelayMs, show);
  }

  leave(close: () => void) {
    this.outside = true;
    this.#after(workspaceCloseDelayMs, close);
  }

  #after(delay: number, action: () => void) {
    this.cancel();
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      action();
    }, delay);
  }
}
