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
import { WarningGate } from "./open-warnings";
import { PlateEditor } from "./plate-editor";
import { failedToolpath, openingToolpath } from "./toolpath-cards";
import { ToolpathMount, ToolpathPreview } from "./toolpath-preview";
import "./page.css";
import "./server-slice.css";
import "./viewport.css";

/** The document runtime keeps a ready model and its worker across visits. */
export class SlicerPage extends LitElement {
  runtime?: BrowserRuntime;
  #reader: ModelReader | undefined;
  #unsubscribe: (() => void) | undefined;
  #focusNext = false;
  #focusLibrary = false;
  #shown: OpenModel["shown"] | undefined;
  #preview: ToolpathPreview | undefined;
  readonly #previewMount = new ToolpathMount();
  readonly #editor = new PlateEditor(this, () => this.requestUpdate());
  readonly #warnings = new WarningGate(
    () => this.requestUpdate(),
    (model, ready, continued) => {
      if (continued) this.#focusNext = true;
      this.#editor.show(this.#runtime, model, ready);
    },
    () => this.#cancelWarnings(),
  );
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
    this.#editor.connect();
    this.addEventListener("keydown", this.#panelKey);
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
    this.#editor.disconnect();
    this.#preview = undefined;
    this.#previewMount.disconnect();
    this.#shown = undefined;
    this.#warnings.clear();
    this.#focusNext = false;
    this.#focusLibrary = false;
    this.removeEventListener("keydown", this.#panelKey);
    super.disconnectedCallback();
  }

  #changed = () => {
    const model = this.#reader?.current;
    const shown = model?.shown;
    if (this.#shown === shown) return;
    this.#shown = shown;
    this.#editor.clear();
    this.#previewMount.disconnect();
    this.#preview = shown?.status === "toolpath" ? new ToolpathPreview(shown.path) : undefined;
    this.#warnings.sync(model);
    if (this.contains(this.ownerDocument.activeElement)) this.#focusNext = true;
    this.requestUpdate();
  };

  protected override updated() {
    const preview = this.#preview ?? this.#editor.preview;
    this.#previewMount.sync(this.#size.isPhone ? undefined : preview, this.#runtime, () => this.requestUpdate());
    this.#editor.updated(this.#runtime);
    if (!this.#focusNext) return;
    this.#focusNext = false;
    const preferred = this.#focusLibrary && this.querySelector<HTMLElement>("[data-from-library]");
    this.#focusLibrary = false;
    (preferred || this.querySelector<HTMLElement>("button,a"))?.focus();
  }

  #panelKey = (event: KeyboardEvent) => {
    if (this.#size.isPhone) return;
    if (event.key === "Escape" && this.#warnings.pending && !event.defaultPrevented) {
      event.preventDefault();
      this.#cancelWarnings();
    } else this.#editor.key(event);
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

  #cancelWarnings = () => {
    this.#focusLibrary = this.#reader?.current?.library !== undefined;
    this.#back();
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
    if (shown.status === "ready") {
      return this.#warnings.prompt() ?? this.#editor.render();
    }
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
        ${
          model && !this.#warnings.pending && (model.ready || (model.toolpath && model.shown.status !== "opening"))
            ? openedIdentity(model, this.#back)
            : nothing
        }
        ${this.#editor.actions()}
      </header>
      ${
        this.#library.active
          ? this.#library.render(this.#cancelLibrary, this.#chooseLibrary, this.#chosenLibrary)
          : this.#body(model)
      }`;
  }
}

export { SlicerPage as element };
