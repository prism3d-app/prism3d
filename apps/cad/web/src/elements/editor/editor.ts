import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, type PropertyValues } from "lit";
import type { OpenDesign } from "../../open/open-design";
import type { PartKind } from "../../select/parts";
import { BodyTree } from "./bodies";
import { documentBar, editorTools, isPanelShortcut } from "./document-bar";
import type { EngineComparison } from "./engine-comparison";
import { CadExport } from "./export";
import { CadExtrude } from "./extrude";
import { FaceRepair } from "./face-repair";
import { CadInspection } from "./inspection";
import { CadMeasure } from "./measure";
import { messages } from "./messages";
import { panel } from "./panel";
import { PartMenu } from "./part-menu";
import { Picking } from "./picking";
import { selectionStatus } from "./selected";
import { boxView } from "./selection-box";
import { CadSketch } from "./sketch";
import { SlowBuild } from "./slow-build";
import { CadViewport } from "./viewport";
import "./editor.css";

export class CadEditor extends LitElement {
  static override properties = {
    runtime: { attribute: false },
    design: { attribute: false },
    engineComparison: { attribute: false },
    canSave: { attribute: false },
    hasPanel: { state: true },
  };

  declare runtime: BrowserRuntime | undefined;
  declare design: OpenDesign | undefined;
  declare engineComparison: EngineComparison | undefined;
  declare canSave: boolean;
  declare hasPanel: boolean;
  #unwatch: (() => void) | undefined;
  readonly #slow = new SlowBuild(this);
  readonly #export = new CadExport(this);
  readonly #repair = new FaceRepair(this);
  readonly #inspection = new CadInspection(this);
  readonly #measure = new CadMeasure(
    this,
    () => !this.showingEnginePreview && !this.#repair.phase && !this.#inspection.section,
  );
  readonly #sketch: CadSketch = new CadSketch(this, () => !this.#extrude.active && this.#canModel());
  readonly #extrude: CadExtrude = new CadExtrude(
    this,
    () => !this.#sketch.active && this.#canModel(),
    this.#sketch.edit,
  );
  readonly #viewport = new CadViewport(this, this.#inspection, this.#repair, this.#measure);
  readonly #menu = new PartMenu(this, this.#inspection);
  readonly #picking = new Picking(this, this.#menu, this.#inspection, this.#repair);
  readonly #bodies = new BodyTree({
    changed: () => this.requestUpdate(),
    focus: this.#picking.focus,
    menu: (event, part) => {
      if (!this.sketching && !this.#repair.phase) this.#menu.fromList(event, part);
    },
    allows: (part) => !this.sketching && (!this.#repair.phase || this.#repair.allows(part)),
    pick: (part) => {
      if (!this.#repair.phase) return false;
      this.#repair.pick(part);
      return true;
    },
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

  get drawing() {
    return this.showingEnginePreview ? undefined : (this.#repair.drawing ?? this.design?.drawing);
  }

  get extruding() {
    return this.#extrude.active;
  }
  get sketching() {
    return this.#sketch.active;
  }
  get viewBodies() {
    return this.#export.enginePreview ?? this.#extrude.viewBodies(this.drawing?.bodies ?? []);
  }
  get showingEnginePreview() {
    return Boolean(this.#export.enginePreview);
  }
  #canModel() {
    return !this.showingEnginePreview && !this.#repair.phase && !this.#inspection.section && !this.#measure.active;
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
      this.#sketch.reset();
      this.#extrude.reset();
      this.#bodies.clear();
      this.#menu.close(false);
      this.#export.close();
      this.#inspection.reset();
      this.#watch();
    }
    const { activeElement } = this.ownerDocument;
    this.#hadFocus = this.contains(activeElement) && Boolean(activeElement?.closest(".cad-editor-messages"));
  }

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
    if (event.defaultPrevented) return;
    if (this.#export.escape(event) || this.#sketch.escape(event) || this.#extrude.escape(event)) {
      event.preventDefault();
      return;
    }
    if (this.sketching || this.extruding || !isPanelShortcut(event)) return;
    event.preventDefault();
    this.#togglePanel();
  };

  #togglePanel = () => {
    this.hasPanel = !this.hasPanel;
  };

  requestParts(kind?: PartKind) {
    this.design?.drawing.selection.request(kind);
    this.requestUpdate();
  }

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

  protected override render() {
    const { design, hasPanel } = this;
    if (!design) return nothing;
    const { shown } = design;
    const isSlow = this.#slow.isSlow(shown.isBuilding);
    const modeling = this.sketching || this.extruding;
    return html`
      ${documentBar(design, () => this.runtime ?? runtimeFor(this.ownerDocument), {
        canSave: this.canSave,
        modeling,
        open: this.#close,
        save: this.#save,
      })}
      ${editorTools(modeling ? undefined : hasPanel, this.#togglePanel, this.#modelTools())}
      <section class="cad-editor-view" aria-label="Design" aria-busy=${shown.isBuilding}>
        <div ?hidden=${this.#sketch.coversModel}>
          ${this.#viewport.render()}
          <div class="cad-editor-box-layer">${boxView(this.#picking.box)}</div>
          ${this.#inspection.renderHandle(this.#viewport.view)}
          ${
            hasPanel || this.extruding
              ? panel(design, this.#bodies, {
                  repair: this.#repair,
                  modeling,
                  edit: this.#stepAction,
                  changed: () => this.requestUpdate(),
                })
              : nothing
          }
          ${this.extruding ? this.#extrude.render(this.#viewport.view) : messages(design, isSlow, this.#edit, this.#repair)}
          ${this.#menu.render()}
          ${this.#export.render()}
        </div>
        ${this.#sketch.render()}
      </section>
      <footer class="cad-editor-status">
        ${this.#status(design, isSlow)}
        <p class="cad-editor-note cad-editor-shortcut">
          <kbd class="cad-editor-key">Shift+H</kbd> ${hasPanel ? "Hide panels" : "Show panels"}
        </p>
        <p class="cad-editor-note">${shown.state.design.units}</p>
      </footer>`;
  }

  #modelTools() {
    if (this.#sketch.active) return [this.#sketch.tool()];
    if (this.extruding) return [this.#extrude.tool()];
    return [this.#sketch.tool(), this.#extrude.tool(), this.#measure.tool(), this.#export.tool()];
  }

  #status(design: OpenDesign, isSlow: boolean) {
    if (this.#sketch.active) return this.#sketch.status();
    if (this.extruding) return this.#extrude.status();
    return selectionStatus(design, isSlow, this.#picking, this.#inspection, this.#repair);
  }

  #stepAction = (step: Parameters<CadSketch["canEdit"]>[0]) => {
    if (this.#sketch.canEdit(step)) return () => this.#sketch.edit(step);
    if (this.#extrude.canEdit(step)) return () => this.#extrude.edit(step);
    return undefined;
  };
}

export { CadEditor as element };
