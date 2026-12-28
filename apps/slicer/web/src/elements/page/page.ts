import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import { ScreenSize } from "../../../../../../shared/web/src/screen-size";
import { ModelReader, type OpenModel } from "../../open/open-model";
import { platesFor } from "./plates";
import { refusal } from "./refusal";
import picture from "./spool-holder.svg?url&no-inline";
import "./page.css";

/** The document runtime keeps a ready model and its worker across visits. */
export class SlicerPage extends LitElement {
  runtime?: BrowserRuntime;
  #reader: ModelReader | undefined;
  #unsubscribe: (() => void) | undefined;
  #focusNext = false;
  #shown: OpenModel["shown"] | undefined;
  #plates: ReturnType<typeof platesFor> | undefined;
  readonly #size = new ScreenSize(this, () => this.toggleAttribute("data-fill", !this.#size.isPhone));

  get #runtime() {
    return this.runtime ?? runtimeFor(this.ownerDocument);
  }

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    const { openWork } = this.#runtime;
    this.#reader = new ModelReader(openWork, this.getAttribute("kernel-base") ?? undefined);
    this.#unsubscribe = openWork.subscribe(this.#changed);
    this.#changed();
    this.requestUpdate();
  }

  override disconnectedCallback() {
    this.#unsubscribe?.();
    this.#reader?.leave();
    this.#reader = undefined;
    if (this.#plates) this.#plates.update = undefined;
    this.#plates = undefined;
    this.#shown = undefined;
    this.#focusNext = false;
    super.disconnectedCallback();
  }

  #changed = () => {
    const model = this.#reader?.current;
    const shown = model?.shown;
    if (this.#shown === shown) return;
    this.#shown = shown;
    if (this.#plates) this.#plates.update = undefined;
    this.#plates = model && shown?.status === "ready" ? platesFor(model, shown) : undefined;
    if (this.#plates) this.#plates.update = () => this.requestUpdate();
    if (this.contains(this.ownerDocument.activeElement)) this.#focusNext = true;
    this.requestUpdate();
  };

  protected override updated() {
    if (!this.#focusNext) return;
    this.#focusNext = false;
    this.querySelector<HTMLElement>("button,a")?.focus();
  }

  #choose = () => this.querySelector("input")?.click();

  #chosen = ({ currentTarget }: Event) => {
    if (!(currentTarget instanceof HTMLInputElement)) return;
    const [file] = currentTarget.files ?? [];
    currentTarget.value = "";
    if (!file || this.#size.isPhone) return;
    this.#focusNext = true;
    this.#reader?.open(file.name, file);
  };

  #back = () => {
    this.#focusNext = true;
    this.#reader?.cancel();
  };

  #cancel() {
    return html`<button type="button" data-action="secondary" @click=${this.#back}>Cancel</button>`;
  }

  #source() {
    return html`
      <section class="slicer-page-card" aria-label="Open in Slicer">
        <img class="slicer-page-picture" src=${picture} alt="" width="218" height="139">
        <h2 class="slicer-page-title">Open in Slicer</h2>
        <p class="slicer-page-note slicer-page-intro">Open a 3MF with its plates, or start a new plate with an STL, STEP or CAD part.</p>
        <button type="button" data-action="secondary" @click=${this.#choose}>From this device</button>
      </section>`;
  }

  #opening(name: string) {
    return html`
      <section class="slicer-page-card">
        <h2 class="slicer-page-heading">Opening ${name}…</h2>
        <p class="slicer-page-note">Reading geometry…</p>
        <progress class="slicer-page-progress" aria-label="Opening ${name}"></progress>
        <p class="slicer-page-caption">You can cancel while the file opens.</p>
        ${this.#cancel()}
      </section>`;
  }

  #primaryRecovery(model: OpenModel) {
    const { status } = model.shown;
    if (status === "failed") {
      return html`<button type="button" data-action="primary"
        @click=${() => this.#reader?.open(model.name, model.file)}>Try again</button>`;
    }
    if ((status === "no-result" || status === "out-of-date") && this.#runtime.apiBase("cad")) {
      return html`<a class="link-chip" href=${appHref("/workspace/cad", this.ownerDocument)}>Open in CAD</a>`;
    }
    return nothing;
  }

  #recovery(model: OpenModel) {
    const primary = this.#primaryRecovery(model);
    return html`
      <div class="slicer-page-actions">
        ${primary}
        <button type="button" data-action=${primary === nothing ? "primary" : "secondary"} @click=${this.#choose}>Choose another file</button>
        ${primary === nothing ? this.#cancel() : nothing}
      </div>`;
  }

  #body(model: OpenModel | undefined) {
    if (!model) return this.#source();
    const { name, shown } = model;
    if (shown.status === "closed") return this.#source();
    if (shown.status === "opening") return this.#opening(name);
    if (shown.status === "ready") return this.#plates?.render();
    const message = refusal(shown);
    return html`
      <section class="slicer-page-card" role="alert" data-error=${shown.status}>
        <h2 class="slicer-page-error">${message.title ?? name}</h2>
        ${message.title ? html`<p class="slicer-page-note">${name}</p>` : nothing}
        <p class="slicer-page-note">${message.detail}</p>
        ${this.#recovery(model)}
      </section>`;
  }

  #identity(name: string) {
    return html`
      <div class="slicer-page-identity">
        <span class="slicer-page-name">${name}</span>
        <span class="slicer-page-caption">Browser copy / Not in Library</span>
      </div>
      <button type="button" data-action="secondary" @click=${this.#back}>Open…</button>`;
  }

  #phone() {
    return html`
      <div class="slicer-page-phone" data-screen="phone">
        <p class="slicer-page-label">Workspace　/　Slicer</p>
        <h1>The slicer needs a larger screen</h1>
        ${
          this.#runtime.apiBase("projects")
            ? html`
          <a class="link-chip" href=${appHref("/workspace/library", this.ownerDocument)}>← Library</a>`
            : nothing
        }
        <section class="card slicer-page-narrow">
          <h2 class="slicer-page-subtitle">Open this on a computer</h2>
          <p class="slicer-page-note">Plates can’t be prepared on a phone. Open this link on a computer.</p>
        </section>
        ${
          this.#runtime.apiBase("help")
            ? html`
          <a class="link-chip" href=${appHref("/help/slicer/open-model", this.ownerDocument)}>Slicer guide</a>`
            : nothing
        }
      </div>`;
  }

  protected override render() {
    if (this.#size.isPhone) return this.#phone();
    const model = this.#reader?.current;
    return html`
      <input hidden type="file" aria-label="Device file" accept=".3mf,.stl,.step,.stp,.cad,.gcode,.bgcode" @change=${this.#chosen}>
      <header class="slicer-page-bar">
        <h1 class="slicer-page-heading">Slicer</h1>
        ${model?.shown.status === "ready" ? this.#identity(model.name) : nothing}
      </header>
      ${this.#body(model)}`;
  }
}

export { SlicerPage as element };
