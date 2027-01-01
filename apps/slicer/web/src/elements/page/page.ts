import type { SavedRevision } from "@prism3d/shared/library";
import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import { RevisionHandoff } from "../../../../../../shared/web/src/revision-handoff";
import { ScreenSize } from "../../../../../../shared/web/src/screen-size";
import { MODEL_EXTENSIONS, TOOLPATH_EXTENSIONS } from "../../open/kinds";
import { ModelReader } from "../../open/model-reader";
import type { OpenModel, OpenResult } from "../../open/open-model";
import { isToolpathRefusal } from "../../toolpath/format";
import { DraftRecovery } from "./draft-recovery";
import { failed, openedIdentity, opening, type Recovery, sources, tooNarrow } from "./file-cards";
import { LibraryChoice } from "./library-choice";
import { libraryReadOnly } from "./library-read-only";
import { WarningGate } from "./open-warnings";
import { PlateEditor } from "./plate-editor";
import { failedToolpath, openingToolpath } from "./toolpath-cards";
import { ToolpathMount } from "./toolpath-mount";
import { ToolpathPreview } from "./toolpath-preview";
import "./page.css";
import "./server-slice.css";
import "./viewport.css";

type Focus = "first" | "library" | "device" | "review";

/** The document runtime keeps a ready model and its worker across visits. */
export class SlicerPage extends LitElement {
  runtime?: BrowserRuntime;
  #reader: ModelReader | undefined;
  #unsubscribe: (() => void) | undefined;
  #focus: Focus | undefined;
  #shown: OpenModel["shown"] | undefined;
  #preview: ToolpathPreview | undefined;
  readonly #previewMount = new ToolpathMount();
  readonly #editor = new PlateEditor(this, () => this.requestUpdate());
  readonly #warnings = new WarningGate(
    () => this.requestUpdate(),
    (model, ready, continued) => {
      if (continued) this.#focus = "review";
      this.#editor.show(this.#runtime, model, ready);
    },
    () => this.#returnToSource(),
  );
  readonly #library = new LibraryChoice();
  readonly #drafts = new DraftRecovery(this);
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
    this.#reader = ModelReader.forRuntime(this.#runtime, this.getAttribute("kernel-base") ?? undefined);
    this.#unsubscribe = this.#runtime.openWork.subscribe(this.#changed);
    this.#editor.connect();
    this.addEventListener("keydown", this.#panelKey);
    this.#changed();
    this.#openHandoff();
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
    this.#drafts.clear();
    this.#focus = undefined;
    this.removeEventListener("keydown", this.#panelKey);
    super.disconnectedCallback();
  }

  #changed = () => {
    const model = this.#reader?.current;
    const shown = model?.shown;
    this.#drafts.sync(this.#runtime, this.#reader, !this.#size.isPhone && !this.#handoff.waiting);
    if (this.#shown === shown) return;
    this.#shown = shown;
    this.#editor.clear();
    this.#previewMount.disconnect();
    const tablet = this.ownerDocument.defaultView?.matchMedia("(width < 1024px)").matches;
    this.#preview =
      shown?.status === "toolpath"
        ? new ToolpathPreview(shown.path, { showResults: !model?.deviceToolpath || !tablet })
        : undefined;
    this.#warnings.sync(model);
    if (this.contains(this.ownerDocument.activeElement)) this.#focus ??= "first";
  };

  protected override updated() {
    const preview = this.#preview ?? this.#editor.preview;
    this.#previewMount.sync(this.#size.isPhone ? undefined : preview, this.#runtime, () => this.requestUpdate());
    this.#editor.updated(this.#runtime);
    const focus = this.#focus;
    if (!focus) return;
    this.#focus = undefined;
    const preferred =
      focus === "first" ? "[data-device-preview] [data-preview-recovery]" : `[data-slicer-focus="${focus}"]`;
    (this.querySelector<HTMLElement>(preferred) ?? this.querySelector<HTMLElement>("button,a"))?.focus();
  }

  #panelKey = (event: KeyboardEvent) => {
    if (this.#size.isPhone) return;
    const model = this.#reader?.current;
    const canCancel = this.#warnings.pending || (model?.deviceToolpath && model.shown.status === "opening");
    if (event.key === "Escape" && !event.defaultPrevented && canCancel) {
      event.preventDefault();
      this.#returnToSource();
    } else this.#editor.key(event);
  };

  #choose = () => this.querySelector("input")?.click();

  #chooseLibrary = () => {
    if (this.#size.isPhone || !this.#runtime.apiBase("projects")) return;
    this.#focus = "first";
    void this.#library.show(this.#runtime, () => this.requestUpdate());
  };

  #cancelLibrary = () => {
    this.#library.clear();
    this.#focus = "library";
    this.#back();
  };

  #chosenLibrary = (event: CustomEvent<SavedRevision>) => {
    const saved = this.#library.chosen(event, this.#runtime);
    if (!saved || this.#size.isPhone) return;
    this.#library.clear();
    this.#focus = "first";
    this.#reader?.openLibrary(this.#runtime, saved);
  };

  #openHandoff = () => {
    const reader = this.#reader;
    if (!reader || this.#size.isPhone) return;
    const model = reader.current;
    void this.#handoff.start(
      this.#runtime,
      (saved) => {
        this.#focus = "first";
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
    this.#focus = "first";
    this.#reader?.open(file.name, file);
  };

  #back = () =>
    this.#drafts.leave(this.#reader?.current, () => {
      this.#focus ??= "first";
      this.#reader?.cancel();
      this.#openHandoff();
    });
  #returnToSource = () => {
    this.#focus = this.#reader?.current?.library ? "library" : "device";
    this.#back();
  };

  #body(model: OpenModel | undefined) {
    if (!model || model.shown.status === "closed") {
      return sources(this.#choose, this.#runtime.apiBase("projects") ? this.#chooseLibrary : undefined);
    }
    const { shown } = model;
    if (shown.status === "opening") {
      return model.toolpath
        ? openingToolpath(model, model.deviceToolpath ? this.#returnToSource : this.#backToLibrary)
        : opening(model.name, shown.receiving === true, this.#back);
    }
    if (shown.status === "ready") {
      return this.#warnings.prompt() ?? this.#editor.render();
    }
    if (shown.status === "toolpath") return this.#preview?.render(() => this.requestUpdate());
    return this.#refused(model, shown);
  }

  #refused(model: OpenModel, shown: Exclude<OpenResult, { status: "ready" | "toolpath" }>) {
    const saved = model.library?.saved;
    const actions: Recovery = {
      retry: () =>
        saved ? this.#reader?.openLibrary(this.#runtime, saved) : this.#reader?.open(model.name, model.source),
      choose: saved ? this.#chooseLibrary : this.#choose,
      back: this.#back,
      cadHref: this.#runtime.apiBase("cad") ? appHref("/workspace/cad", this.ownerDocument) : undefined,
    };
    const message =
      isToolpathRefusal(shown) || model.toolpath
        ? failedToolpath(shown.status, model.deviceToolpath, actions)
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
      <div class="slicer-page-chrome"><header class="slicer-page-bar">
        <h1 class="slicer-page-heading">Slicer</h1>
        ${
          model && !this.#warnings.pending && (model.ready || (model.toolpath && model.shown.status !== "opening"))
            ? openedIdentity(model, this.#runtime, model.deviceToolpath ? this.#returnToSource : this.#back)
            : nothing
        }
        ${this.#editor.actions()}
      </header>${libraryReadOnly(this.#runtime, model)}${this.#drafts.notice(model)}</div>
      ${
        this.#library.active
          ? this.#library.render(this.#cancelLibrary, this.#chooseLibrary, this.#chosenLibrary)
          : this.#body(model)
      }`;
  }
}
export { SlicerPage as element };
