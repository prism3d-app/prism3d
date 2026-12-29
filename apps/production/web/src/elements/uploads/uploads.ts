import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import { PRINT_QUEUE } from "../../../../../../shared/web/src/print-uploads";
import "./uploads.css";

/** Print queue provides the page; Projects provides the private upload workflow and its data. */
export class ProductionUploads extends LitElement {
  runtime?: BrowserRuntime;
  #screen: HTMLElement | undefined;
  #pending: Promise<HTMLElement> | undefined;
  #error: string | undefined;

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    if (!this.#screen) void this.#place();
  }

  override disconnectedCallback() {
    this.#pending = undefined;
    super.disconnectedCallback();
  }

  async #place() {
    const runtime = this.runtime ?? runtimeFor(this.ownerDocument);
    if (!runtime.apiBase("projects")) {
      this.#error = "Print uploads are not available on this installation.";
      this.requestUpdate();
      return;
    }
    const pending = runtime.place("projects", "projects-print-uploads");
    this.#error = undefined;
    this.#pending = pending;
    try {
      const screen = await pending;
      if (this.#pending !== pending) return;
      this.#screen = screen;
    } catch {
      if (this.#pending !== pending) return;
      this.#error = "Could not load Print uploads. Reload the page to try again.";
    }
    this.requestUpdate();
  }

  protected override render() {
    return (
      this.#screen ??
      html`<h1>Your print uploads</h1>
        <p role=${this.#error ? "alert" : "status"}>${this.#error ?? "Loading print uploads…"}</p>
        <a class="link-chip" href=${appHref(PRINT_QUEUE, this.ownerDocument)}>Print queue</a>`
    );
  }
}

export { ProductionUploads as element };
