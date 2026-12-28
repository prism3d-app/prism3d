import type { SavedRevision } from "@prism3d/shared/library";
import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import { RevisionHandoff } from "../../../../../../shared/web/src/revision-handoff";
import { ScreenSize } from "../../../../../../shared/web/src/screen-size";
import { MODEL_EXTENSIONS, TOOLPATH_EXTENSIONS } from "../../open/kinds";
import { ModelReader, type OpenModel, type OpenResult } from "../../open/open-model";
import { isToolpathRefusal } from "../../toolpath/format";
import { failed, openedIdentity, opening, type Recovery, sources, tooNarrow } from "./file-cards";
import { LibraryChoice } from "./library-choice";
import { fitPanels, usePanelKey } from "./panels";
import { PlateViewport } from "./plate-viewport";
import { platesFor } from "./plates";
import { failedToolpath, openingToolpath } from "./toolpath-cards";
import { ToolpathMount, ToolpathPreview } from "./toolpath-preview";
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
  #preview: ToolpathPreview | undefined;
  readonly #previewMount = new ToolpathMount();
  #small: MediaQueryList | undefined;
  readonly #viewport = new PlateViewport();
  readonly #library = new LibraryChoice();
  readonly #handoff = new RevisionHandoff(this, "slicer");
  readonly #size = new ScreenSize(this, () => {
    this.toggleAttribute("data-fill", !this.#size.isPhone);
    if (this.#size.isPhone) this.#handoff.stop();
    else this.#openHandoff();
  });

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
    this.#openHandoff();
    this.requestUpdate();
  }

  override disconnectedCallback() {
    this.#unsubscribe?.();
    this.#handoff.stop();
    this.#reader?.leave();
    this.#reader = undefined;
    this.#library.clear();
    if (this.#plates) this.#plates.update = undefined;
    this.#plates = undefined;
    this.#preview = undefined;
    this.#previewMount.disconnect();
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
    this.#previewMount.disconnect();
    this.#preview = shown?.status === "toolpath" ? new ToolpathPreview(shown.path) : undefined;
    if (this.#plates) {
      this.#plates.update = () => this.requestUpdate();
      this.#responsive();
    }
    if (this.contains(this.ownerDocument.activeElement)) this.#focusNext = true;
    this.requestUpdate();
  };

  protected override updated() {
    this.#previewMount.sync(this.#size.isPhone ? undefined : this.#preview, this.#runtime, () => this.requestUpdate());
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
    fitPanels(this, this.#plates, this.#small?.matches ?? false);
    this.requestUpdate();
  };

  #panelKey = (event: KeyboardEvent) => {
    this.#viewport.escape(event);
    if (this.#plates && !this.#size.isPhone) usePanelKey(this, this.#plates, event);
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

  #openHandoff = () => {
    const reader = this.#reader;
    if (!reader || this.#size.isPhone) return;
    const model = reader.current;
    void this.#handoff.start(
      this.#runtime,
      (saved) => {
        this.#focusNext = true;
        return reader.openLibrary(this.#runtime, saved).opened;
      },
      model && { saved: model.library?.saved },
    );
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
    this.#openHandoff();
    this.requestUpdate();
  };

  #body(model: OpenModel | undefined) {
    if (!model || model.shown.status === "closed") {
      return sources(this.#choose, this.#runtime.apiBase("projects") ? this.#chooseLibrary : undefined);
    }
    const { shown } = model;
    if (shown.status === "opening") {
      return model.toolpath
        ? openingToolpath(model, this.#backToLibrary)
        : opening(model.name, shown.receiving === true, this.#back);
    }
    if (shown.status === "ready") return this.#plates?.render(this.#viewport.render(this.#plates.preview));
    if (shown.status === "toolpath") return this.#preview?.render(() => this.requestUpdate());
    return this.#refused(model, shown);
  }

  #refused(model: OpenModel, shown: Exclude<OpenResult, { status: "ready" | "toolpath" }>) {
    const actions: Recovery = {
      retry: () => this.#reader?.open(model.name, model.source),
      choose: model.library ? this.#chooseLibrary : this.#choose,
      back: this.#back,
      cadHref: this.#runtime.apiBase("cad") ? appHref("/workspace/cad", this.ownerDocument) : undefined,
    };
    const message =
      isToolpathRefusal(shown) || model.toolpath
        ? failedToolpath(shown.status, actions)
        : failed(model, shown, actions);
    return this.#handoff.selection ? html`${message}${this.#handoff.backLink()}` : message;
  }

  #backToLibrary = () => {
    this.#back();
    this.#chooseLibrary();
  };

  protected override render() {
    if (this.#size.isPhone) return tooNarrow(this.#runtime, this.ownerDocument);
    const model = this.#reader?.current;
    if (this.#handoff.waiting) {
      return model ? this.#handoff.occupied("a file", this.#back) : this.#handoff.render(this.#openHandoff);
    }
    return this.#workspace(model);
  }

  #workspace(model: OpenModel | undefined) {
    return html`
      <input hidden type="file" aria-label="Device file" accept=${[...MODEL_EXTENSIONS, ...TOOLPATH_EXTENSIONS].map((extension) => `.${extension}`).join(",")} @change=${this.#chosen}>
      <header class="slicer-page-bar">
        <h1 class="slicer-page-heading">Slicer</h1>
        ${model && (model.ready || (model.toolpath && model.shown.status !== "opening")) ? openedIdentity(model, this.#back) : nothing}
      </header>
      ${
        this.#library.active
          ? this.#library.render(this.#cancelLibrary, this.#chooseLibrary, this.#chosenLibrary)
          : this.#body(model)
      }`;
  }
}

export { SlicerPage as element };
