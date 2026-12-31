import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, nothing, type ReactiveController, type ReactiveControllerHost } from "lit";
import type { StepTypes } from "../../design/step-types";
import { download, lastFormat, rememberFormat } from "../../export/preference";
import type { ExportFile } from "../../export/write";
import type { OpenDesign } from "../../open/open-design";
import { STEP_TYPES } from "../../step-types";
import { CompareEngines } from "./compare-engines";
import type { EngineComparison } from "./engine-comparison";
import { type ExportChoices, type ExportView, exportDialog } from "./export-dialog";
import { madeWith, type SaveForm, saveForm } from "./export-save";
import { canExport, type ExportSource, exportsSaved, savedSource, shownSource } from "./export-source";
import "./export.css";

interface Host extends ReactiveControllerHost, HTMLElement {
  readonly design: OpenDesign | undefined;
  readonly runtime: BrowserRuntime | undefined;
  readonly engineComparison?: EngineComparison | undefined;
}

const fileOf = ({ format, unit, detail }: ExportChoices): ExportFile =>
  format === "step" ? { format } : { format, unit, detail };

/** The More menu of the toolbar, and the export it leads to. */
export class CadExport implements ReactiveController {
  readonly #engines: CompareEngines;
  #hasMenu = false;
  /** The menu has just opened, and its first item is to take the focus. */
  #opened = false;
  #view: ExportView | undefined;
  /** From Projects, for a design that is in one. */
  #form: SaveForm | undefined;
  #isSaving = false;

  /** `openSaved` builds the revision in Library beside the open design. */
  constructor(
    private readonly host: Host,
    private readonly openSaved = savedSource,
    private readonly types: StepTypes = STEP_TYPES,
  ) {
    this.#engines = new CompareEngines(host);
    host.addController(this);
  }

  get enginePreview() {
    return this.#engines.preview;
  }

  escape(event: KeyboardEvent) {
    return this.#engines.escape(event);
  }

  hostUpdated() {
    const dialog = this.host.querySelector<HTMLDialogElement>(".cad-editor-export");
    if (this.#view && dialog && !dialog.open) dialog.showModal();
    if (!this.#opened) return;
    this.#opened = false;
    this.host.querySelector<HTMLElement>(".cad-editor-more-item:not(:disabled)")?.focus();
  }

  /** The design is gone, or another one is shown. */
  close = () => {
    this.#engines.close(false);
    const { source } = this.#view ?? {};
    if (typeof source === "object") source.close();
    this.#view = undefined;
    this.#form = undefined;
    this.#hasMenu = false;
    this.host.requestUpdate();
  };

  tool() {
    const { design } = this.host;
    return html`<div class="cad-editor-more" @focusout=${this.#left} @keydown=${this.#key}>
      <button type="button" class="chip cad-editor-more-tool" aria-haspopup="menu" aria-expanded=${this.#hasMenu}
        @click=${() => this.#menu(!this.#hasMenu)}>More</button>
      ${
        this.#hasMenu
          ? html`<div class="cad-editor-more-menu" role="menu" aria-label="File actions">
              <button type="button" class="cad-editor-more-item" role="menuitem"
                ?disabled=${!design || !canExport(design)} @click=${this.#start}>
                <span class="cad-editor-more-name">Export…</span>
                <span class="cad-editor-more-note">3MF, STL or STEP</span>
              </button>
              ${this.#engines.menuItem(() => this.#menu(false))}
            </div>`
          : nothing
      }
    </div>`;
  }

  render() {
    return html`${this.#renderExport()}${this.#engines.render()}`;
  }

  #renderExport() {
    const { design } = this.host;
    if (!design || !this.#view) return nothing;
    return html`<dialog class="cad-editor-export" aria-labelledby="cad-editor-export-title" @close=${this.close}>
      ${exportDialog(design, this.#view, {
        choose: this.#choose,
        download: this.#download,
        cancel: this.close,
        save: this.#form && { form: this.#form.element, isSaving: this.#isSaving, start: this.#save },
      })}
    </dialog>`;
  }

  #menu(open: boolean) {
    this.#hasMenu = open;
    this.#opened = open;
    this.host.requestUpdate();
  }

  #left = ({ currentTarget, relatedTarget }: FocusEvent) => {
    if (!(relatedTarget instanceof Node && (currentTarget as Node).contains(relatedTarget))) this.#menu(false);
  };

  #key = (event: KeyboardEvent) => {
    if (!this.#hasMenu) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") return this.#moveFocus(event);
    if (event.key !== "Escape") return;
    event.preventDefault();
    this.#menu(false);
    this.host.querySelector<HTMLElement>(".cad-editor-more-tool")?.focus();
  };

  #moveFocus(event: KeyboardEvent) {
    const items = Array.from(this.host.querySelectorAll(".cad-editor-more-item:not(:disabled)"));
    const focused = this.host.ownerDocument.activeElement;
    const at = focused ? items.indexOf(focused) : -1;
    const direction = event.key === "ArrowDown" ? 1 : -1;
    event.preventDefault();
    const next = items[(at + direction + items.length) % items.length];
    if (next instanceof HTMLElement) next.focus();
  }

  #start = () => {
    const { design } = this.host;
    if (!design) return;
    const choices = { format: lastFormat(), bodies: new Set<string>(), unit: "mm", detail: "fine" } as const;
    this.#hasMenu = false;
    if (design.saved) void this.#loadForm();
    if (!exportsSaved(design)) return this.#from({ ...choices, source: "opening" }, shownSource(design, this.types));
    this.#show({ ...choices, source: "opening" });
    void this.#openSaved(design);
  };

  /** The dialog can be closed, or be another one, by the time the revision is built. */
  async #openSaved(design: OpenDesign) {
    const waiting = this.#view;
    const source = design.saved && (await this.openSaved(this.#runtime, design.saved).catch(() => undefined));
    if (this.#view !== waiting || !waiting) return source?.close();
    this.#from(waiting, source);
  }

  get #runtime() {
    return this.host.runtime ?? runtimeFor(this.host.ownerDocument);
  }

  /** Save to project is offered once Projects has given its form, if the dialog is still open. */
  async #loadForm() {
    const form = await saveForm(this.#runtime);
    if (!this.#view) return;
    this.#form = form;
    this.host.requestUpdate();
  }

  #show(view: ExportView) {
    this.#form?.reset();
    this.#view = { ...view, made: undefined };
    this.host.requestUpdate();
    void this.#make(this.#view);
  }

  /** Every body is chosen to begin with. A design made of triangles starts on 3MF, whatever was used last. */
  #from(view: ExportView, source: ExportSource | undefined) {
    const format = source?.isMesh && view.format === "step" ? "3mf" : view.format;
    this.#show({ ...view, format, source: source ?? "failed", bodies: new Set(source?.bodies.map(({ id }) => id)) });
  }

  #choose = (change: Partial<ExportChoices>) => {
    if (this.#view) this.#show({ ...this.#view, ...change });
  };

  /** The file is made as soon as the choices are, so the dialog can say what is wrong with it before it is taken. */
  async #make(view: ExportView) {
    const { source } = view;
    if (typeof source !== "object") return;
    const bodies = source.bodies.filter(({ id }) => view.bodies.has(id));
    if (!bodies.length) return;
    const { design, seen } = source;
    const made = await design.export({
      seen,
      bodies,
      file: fileOf(view),
      title: this.host.design?.name ?? design.name,
    });
    if (this.#view !== view) return;
    this.#view = { ...view, made: made ?? "failed" };
    this.host.requestUpdate();
  }

  #download = () => {
    const { made, format } = this.#view ?? {};
    const { design } = this.host;
    if (typeof made !== "object" || !format || !design) return;
    download(this.host.ownerDocument, made.file, `${design.name}.${format}`);
    rememberFormat(format);
    this.close();
  };

  /** The form says how it went, so the dialog stays open. The file names the revision it was made from. */
  #save = async () => {
    const view = this.#view;
    const { design } = this.host;
    const form = this.#form;
    if (typeof view?.made !== "object" || typeof view.source !== "object" || !design?.saved || !form) return;
    const { file } = view.made;
    Object.assign(form.element, {
      runtime: this.#runtime,
      from: view.source.revision ?? design.saved,
      name: `${design.name}.${view.format}`,
      tool: "Prism3D CAD",
      settings: madeWith(view, view.source.bodies),
      give: async () => file,
    });
    this.#isSaving = true;
    this.host.requestUpdate();
    const saved = await form.save();
    this.#isSaving = false;
    if (saved) rememberFormat(view.format);
    this.host.requestUpdate();
  };
}
