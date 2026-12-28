import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, type PropertyValues } from "lit";
import type { OpenDesign } from "../../open/open-design";
import { bodyCount, downloadHref } from "../../open/saved-design";
import type { Shown } from "../../open/worker-side";
import type { PartKind } from "../../select/parts";
import { BodyTree, hiddenNote } from "./bodies";
import { messages } from "./messages";
import { panel } from "./panel";
import { PartMenu } from "./part-menu";
import { Picking } from "./picking";
import { selectionText } from "./selected";
import { boxView, crossesBox } from "./selection-box";
import { SlowBuild } from "./slow-build";
import { CadViewport } from "./viewport";
import "./editor.css";

const typing = "input, textarea, select, [contenteditable]";

function isPanelShortcut({ key, shiftKey, ctrlKey, altKey, metaKey, repeat, target }: KeyboardEvent) {
  if (key !== "H" || !shiftKey || ctrlKey || altKey || metaKey || repeat) return false;
  return !(target instanceof Element && target.closest(typing));
}

function origin({ saved, isFromDevice, isAtRisk }: OpenDesign) {
  if (saved) {
    const { projectTitle, revision, branchedFrom } = saved;
    const place = `${projectTitle} / Revision ${revision}`;
    return branchedFrom ? `${place} · Branched from revision ${branchedFrom}` : place;
  }
  if (isAtRisk) return "Only in this tab";
  return isFromDevice ? "From this device" : "Only in this browser";
}

function modelNote({ shown, drawing }: OpenDesign, isSlow: boolean) {
  const isDrawn = drawing.bodies.length > 0;
  if (isDrawn && (isSlow || shown.isPaused)) return "Last built model";
  return isDrawn && shown.failures.size ? "Last good model" : bodyCount(shown);
}

function status({ saved, isSaved }: OpenDesign) {
  if (!saved) return "Not saved yet";
  if (!isSaved) return "Unsaved changes";
  return saved.branchedFrom ? "Branch saved" : "Saved to Library";
}

/** The open design, with its panel beside it. */
export class CadEditor extends LitElement {
  static override properties = {
    runtime: { attribute: false },
    design: { attribute: false },
    canSave: { attribute: false },
    hasPanel: { state: true },
  };

  /** Defaults to the runtime installed by the release host. */
  declare runtime: BrowserRuntime | undefined;
  declare design: OpenDesign | undefined;
  /** There is a Library that this person can save to. */
  declare canSave: boolean;
  declare hasPanel: boolean;
  #unwatch: (() => void) | undefined;
  readonly #slow = new SlowBuild(this);
  readonly #viewport = new CadViewport(this);
  readonly #menu = new PartMenu(this);
  readonly #picking = new Picking(this, this.#menu);
  readonly #bodies = new BodyTree({
    changed: () => this.requestUpdate(),
    menu: (event, part) => this.#menu.fromList(event, part),
  });
  #hadFocus = false;

  constructor() {
    super();
    this.canSave = false;
    this.hasPanel = true;
    this.addController(this.#picking);
    for (const event of ["pointerdown", "keydown", "wheel"])
      this.addEventListener(event, this.#touch, { passive: true });
  }

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.ownerDocument.addEventListener("keydown", this.#key);
    this.addEventListener("viewport-motion", this.#motion);
    this.#watch();
  }

  override disconnectedCallback() {
    this.ownerDocument.removeEventListener("keydown", this.#key);
    this.removeEventListener("viewport-motion", this.#motion);
    this.removeAttribute("data-moving");
    this.#unwatch?.();
    super.disconnectedCallback();
  }

  protected override willUpdate(changed: PropertyValues) {
    if (changed.has("design") && this.isConnected) {
      this.#bodies.clear();
      this.#menu.close(false);
      this.#watch();
    }
    const { activeElement } = this.ownerDocument;
    this.#hadFocus = this.contains(activeElement) && Boolean(activeElement?.closest(".cad-editor-messages"));
  }

  /** The button that was used can be gone with its message. */
  protected override updated() {
    if (!this.#hadFocus || this.contains(this.ownerDocument.activeElement)) return;
    const [next] = [".cad-editor-messages button", ".cad-editor-app"].flatMap((selector) => [
      ...this.querySelectorAll<HTMLElement>(selector),
    ]);
    next?.focus();
  }

  #watch() {
    this.#unwatch?.();
    this.#unwatch = this.design?.subscribe(() => this.requestUpdate());
    this.requestUpdate();
  }

  #key = (event: KeyboardEvent) => {
    if (event.defaultPrevented || !isPanelShortcut(event)) return;
    event.preventDefault();
    this.#togglePanel();
  };

  #togglePanel = () => {
    this.hasPanel = !this.hasPanel;
  };

  /** A tool can ask for a kind until it is finished or cancelled. */
  requestParts(kind?: PartKind) {
    this.design?.drawing.selection.request(kind);
    this.requestUpdate();
  }

  /** The panel fades while the camera moves. */
  #motion = (event: Event) => {
    if (event instanceof CustomEvent) this.toggleAttribute("data-moving", event.detail === true);
  };

  #save = () => this.dispatchEvent(new CustomEvent("cad-save", { bubbles: true }));

  #edit = () => {
    const detail = this.design?.editing?.readOnly?.finished?.newer;
    this.dispatchEvent(new CustomEvent("cad-edit", { bubbles: true, detail }));
  };

  /** Looking around counts as activity too. */
  #touch = () => this.design?.editing?.touch();

  #close = () => this.dispatchEvent(new CustomEvent("cad-close", { bubbles: true }));

  #changes(design: OpenDesign, { canUndo, canRedo, unavailable }: Shown) {
    if (unavailable) return html`<p class="cad-editor-note">View only</p>`;
    if (design.editing?.readOnly) return html`<p class="cad-editor-note">Read only</p>`;
    return html`
      <button type="button" data-action="secondary" ?disabled=${!canUndo} @click=${() => design.undo()}>Undo</button>
      <button type="button" data-action="secondary" ?disabled=${!canRedo} @click=${() => design.redo()}>Redo</button>
      <p class="cad-editor-note" role="status">${status(design)}</p>`;
  }

  #saveButton({ saved, isSaved }: OpenDesign) {
    return html`
      <button type="button" data-action="primary" ?disabled=${isSaved} @click=${this.#save}>
        ${saved ? "Save revision" : "Save"}
      </button>`;
  }

  #last(design: OpenDesign, { unavailable }: Shown) {
    const { saved, editing } = design;
    if (unavailable) return nothing;
    if (!editing?.readOnly || !saved) return this.canSave ? this.#saveButton(design) : nothing;
    const href = downloadHref(this.runtime ?? runtimeFor(this.ownerDocument), saved);
    return href ? html`<a class="cad-editor-download" href=${href} download=${saved.fileName}>Download</a>` : nothing;
  }

  #header(design: OpenDesign, shown: Shown) {
    return html`
      <header class="cad-editor-bar">
        <h1 class="cad-editor-app" tabindex="-1">CAD</h1>
        <div class="cad-editor-document">
          <p class="cad-editor-name">${design.name}</p>
          <p class="cad-editor-note">${origin(design)}</p>
        </div>
        ${this.#changes(design, shown)}
        <button type="button" data-action="secondary" @click=${this.#close}>Open…</button>
        ${this.#last(design, shown)}
      </header>`;
  }

  /** What is selected or pointed at takes the place of how many bodies there are, but not of a warning. */
  #status(design: OpenDesign, isSlow: boolean) {
    const { shown, drawing } = design;
    const box = this.#picking.box;
    const { title, details } = box
      ? {
          title: "Box selection",
          details: crossesBox(box)
            ? ["Right to left", "Also selects what the box touches"]
            : ["Left to right", "Selects only what's inside"],
        }
      : selectionText(shown, drawing);
    const note = modelNote(design, isSlow);
    const about = details.length && note === bodyCount(shown) ? details : [...details, note];
    return html`
      <p class="cad-editor-selection" role="status" aria-label="Selection">${title}</p>
      <p class="cad-editor-note cad-editor-about">${[...about, hiddenNote(shown, drawing)].filter(Boolean).join(" · ")}</p>`;
  }

  protected override render() {
    const { design, hasPanel } = this;
    if (!design) return nothing;
    const { shown } = design;
    const isSlow = this.#slow.isSlow(shown.isBuilding);
    return html`
      ${this.#header(design, shown)}
      <div class="cad-editor-tools" role="toolbar" aria-label="Tools">
        <button type="button" class="chip" @click=${this.#togglePanel}>${hasPanel ? "Hide steps" : "Show steps"}</button>
      </div>
      <section class="cad-editor-view" aria-label="Design" aria-busy=${shown.isBuilding}>
        ${this.#viewport.render()}
        <div class="cad-editor-box-layer">${boxView(this.#picking.box)}</div>
        ${hasPanel ? panel(shown, this.#bodies.rows(shown, design.drawing)) : nothing} ${messages(design, isSlow, this.#edit)}
        ${this.#menu.render()}
      </section>
      <footer class="cad-editor-status">
        ${this.#status(design, isSlow)}
        <p class="cad-editor-note cad-editor-shortcut">
          <kbd class="cad-editor-key">Shift+H</kbd> ${hasPanel ? "Hide panels" : "Show panels"}
        </p>
        <p class="cad-editor-note">${shown.state.design.units}</p>
      </footer>`;
  }
}

export { CadEditor as element };
