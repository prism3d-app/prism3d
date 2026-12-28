import type { SavedRevision } from "@prism3d/shared/library";
import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import { ScreenSize } from "../../../../../../shared/web/src/screen-size";
import { MODEL_EXTENSIONS, TOOLPATH_EXTENSIONS } from "../../open/kinds";
import { ModelReader, type OpenModel } from "../../open/open-model";
import { failed, openedIdentity, opening, sources } from "./file-cards";
import { LibraryChoice } from "./library-choice";
import { panelKey } from "./panels";
import { PlateViewport } from "./plate-viewport";
import { platesFor } from "./plates";
import "./page.css";
import "./viewport.css";

/** The document runtime keeps a ready model and its worker across visits. */
export class SlicerPage extends LitElement {
  runtime?: BrowserRuntime;
  #reader: ModelReader | undefined;
  #unsubscribe: (() => void) | undefined;
  #focusNext = false;
  #focusLibrary = false;
  #shown: OpenModel["shown"] | undefined;
  #plates: ReturnType<typeof platesFor> | undefined;
  #small: MediaQueryList | undefined;
  readonly #viewport = new PlateViewport();
  readonly #library = new LibraryChoice();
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
    this.#library.clear();
    if (this.#plates) this.#plates.update = undefined;
    this.#plates = undefined;
    this.#shown = undefined;
    this.#focusNext = false;
    this.#focusLibrary = false;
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
    const preferred = this.#focusLibrary && this.querySelector<HTMLElement>("[data-from-library]");
    this.#focusLibrary = false;
    (preferred || this.querySelector<HTMLElement>("button,a"))?.focus();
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

  #chooseLibrary = () => {
    if (this.#size.isPhone || !this.#runtime.apiBase("projects")) return;
    this.#focusNext = true;
    void this.#library.show(this.#runtime, () => this.requestUpdate());
  };

  #cancelLibrary = () => {
    this.#library.clear();
    this.#focusLibrary = true;
    this.#back();
  };

  #chosenLibrary = (event: CustomEvent<SavedRevision>) => {
    const saved = this.#library.chosen(event, this.#runtime);
    if (!saved || this.#size.isPhone) return;
    this.#library.clear();
    this.#focusNext = true;
    this.#reader?.openLibrary(this.#runtime, saved);
  };

  #chosen = ({ currentTarget }: Event) => {
    if (!(currentTarget instanceof HTMLInputElement)) return;
    const [file] = currentTarget.files ?? [];
    currentTarget.value = "";
    if (!file || this.#size.isPhone) return;
    this.#library.clear();
    this.#focusNext = true;
    this.#reader?.open(file.name, file);
  };

  #back = () => {
    this.#focusNext = true;
    this.#reader?.cancel();
    this.requestUpdate();
  };

  #body(model: OpenModel | undefined) {
    if (!model || model.shown.status === "closed") {
      return sources(this.#choose, this.#runtime.apiBase("projects") ? this.#chooseLibrary : undefined);
    }
    const { name, shown } = model;
    if (shown.status === "opening") return opening(name, shown.receiving === true, this.#back);
    if (shown.status === "ready") return this.#plates?.render(this.#viewport.render(this.#plates.preview));
    return failed(model, shown, {
      retry: () => this.#reader?.open(name, model.source),
      choose: model.library ? this.#chooseLibrary : this.#choose,
      back: this.#back,
      cadHref: this.#runtime.apiBase("cad") ? appHref("/workspace/cad", this.ownerDocument) : undefined,
    });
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
      <input hidden type="file" aria-label="Device file" accept=${[...MODEL_EXTENSIONS, ...TOOLPATH_EXTENSIONS].map((extension) => `.${extension}`).join(",")} @change=${this.#chosen}>
      <header class="slicer-page-bar">
        <h1 class="slicer-page-heading">Slicer</h1>
        ${model?.shown.status === "ready" ? openedIdentity(model, this.#back) : nothing}
      </header>
      ${
        this.#library.active
          ? this.#library.render(this.#cancelLibrary, this.#chooseLibrary, this.#chosenLibrary)
          : this.#body(model)
      }`;
  }
}

export { SlicerPage as element };
