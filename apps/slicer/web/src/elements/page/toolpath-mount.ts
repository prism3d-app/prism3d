import type { BrowserRuntime } from "@prism3d/shared/runtime";
import type { ToolpathPreview } from "./toolpath-preview";

/** A slow publication load must not hold a draw packet for each superseded file. */
export class ToolpathMount {
  #current: ToolpathPreview | undefined;
  #pending = false;

  sync(preview: ToolpathPreview | undefined, runtime: BrowserRuntime, update: () => void) {
    this.#current = preview;
    if (!preview || preview.placed || this.#pending) return;
    this.#pending = true;
    void this.#place(runtime, update);
  }

  async #place(runtime: BrowserRuntime, update: () => void) {
    let view: HTMLElement | undefined;
    try {
      view = await runtime.place("host", "viewport-view");
    } catch {
      // The currently shown preview reports publication failure without losing its file actions.
    }
    this.#pending = false;
    if (!this.#current) return;
    this.#current.attach(view);
    update();
  }

  disconnect() {
    this.#current = undefined;
  }
}
