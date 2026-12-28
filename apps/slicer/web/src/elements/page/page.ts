import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import { ScreenSize } from "../../../../../../shared/web/src/screen-size";
import { ModelReader, type OpenModel } from "../../open/open-model";
import { panelKey } from "./panels";
import { PlateViewport } from "./plate-viewport";
import { platesFor } from "./plates";
import { refusal } from "./refusal";
import picture from "./spool-holder.svg?url&no-inline";
import "./page.css";
import "./viewport.css";

/** The document runtime keeps a ready model and its worker across visits. */
export class SlicerPage extends LitElement {
  runtime?: BrowserRuntime;
  #reader: ModelReader | undefined;
  #unsubscribe: (() => void) | undefined;
  #focusNext = false;
  #shown: OpenModel["shown"] | undefined;
  #plates: ReturnType<typeof platesFor> | undefined;
  #small: MediaQueryList | undefined;
  readonly #viewport = new PlateViewport();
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
    this.#small = this.ownerDocument.defaultView?.matchMedia("(width <= 1024px)");
    this.#small?.addEventListener("change", this.#responsive);
    this.addEventListener("keydown", this.#panelKey);
    this.addEventListener("viewport-motion", this.#motion);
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
    this.#viewport.disconnect();
    this.removeAttribute("data-moving");
    this.#small?.removeEventListener("change", this.#responsive);
    this.removeEventListener("keydown", this.#panelKey);
    this.removeEventListener("viewport-motion", this.#motion);
    super.disconnectedCallback();
  }

  #changed = () => {
    const model = this.#reader?.current;
    const shown = model?.shown;
    if (this.#shown === shown) return;
    this.#shown = shown;
    if (this.#plates) this.#plates.update = undefined;
    this.#plates = model && shown?.status === "ready" ? platesFor(model, shown) : undefined;
    if (this.#plates) {
      this.#plates.update = () => this.requestUpdate();
      this.#responsive();
    }
    if (this.contains(this.ownerDocument.activeElement)) this.#focusNext = true;
    this.requestUpdate();
  };

  protected override updated() {
    const workspace = this.querySelector<HTMLElement>(".slicer-page-workspace");
    if (workspace && this.#plates) {
      this.#viewport.sync(this.#runtime, workspace, this.#plates.preview, () => this.requestUpdate());
    } else {
      this.#viewport.disconnect();
      this.removeAttribute("data-moving");
    }
    if (!this.#focusNext) return;
    this.#focusNext = false;
    this.querySelector<HTMLElement>("button,a")?.focus();
  }

  #responsive = () => {
    if (!this.#plates) return;
    this.#plates.panels.small = this.#small?.matches ?? false;
    for (const panel of ["plates", "settings"] as const) {
      const focused = this.ownerDocument.activeElement;
      const selector = panel === "plates" ? ".slicer-page-panel" : ".slicer-page-settings";
      if (!this.#plates.panels.shows(panel) && focused?.closest(selector)) this.#focusPanel(panel);
    }
    this.requestUpdate();
  };

  #focusPanel(panel: "plates" | "settings") {
    this.querySelector<HTMLElement>(`[data-panel="${panel}"]`)?.focus();
  }

  #panelKey = (event: KeyboardEvent) => {
    const panel = panelKey(event);
    if (!panel || !this.#plates || this.#size.isPhone) return;
    event.preventDefault();
    this.#plates.toggle(panel);
    if (panel !== "both") this.#focusPanel(panel);
    else if (this.ownerDocument.activeElement?.closest(".slicer-page-panel,.slicer-page-settings"))
      this.#focusPanel("plates");
  };

  #motion = (event: Event) => {
    if (!(event instanceof CustomEvent) || typeof event.detail !== "boolean") return;
    const typing = this.ownerDocument.activeElement?.closest("input,textarea,select,[contenteditable]");
    this.toggleAttribute("data-moving", event.detail && !typing);
  };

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
    if (shown.status === "ready") return this.#plates?.render(this.#viewport.render(this.#plates.preview));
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
