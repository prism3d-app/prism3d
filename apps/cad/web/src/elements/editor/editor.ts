import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, type PropertyValues } from "lit";
import type { OpenDesign } from "../../open/open-design";
import type { PartKind, Picked } from "../../select/parts";
import type { Selection } from "../../select/selection";
import { AgentPanel } from "./agent-panel";
import { BodyTree } from "./bodies";
import { documentBar, editorTools, isPanelShortcut } from "./document-bar";
import { editorPanels } from "./editor-panels";
import type { EngineComparison } from "./engine-comparison";
import { CadExport } from "./export";
import { FaceRepair } from "./face-repair";
import { CadInspection } from "./inspection";
import { CadMeasure } from "./measure";
import { ModelTools } from "./model-tools";
import { PartMenu } from "./part-menu";
import { Picking } from "./picking";
import { selectionStatus } from "./selected";
import { boxView } from "./selection-box";
import { CadSizes } from "./sizes";
import { SlowBuild } from "./slow-build";
import { StepActions } from "./step-actions";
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
  readonly #agent = new AgentPanel(this);
  readonly #measure = new CadMeasure(
    this,
    () => !this.showingEnginePreview && !this.#repair.phase && !this.#inspection.section,
  );
  readonly #model = new ModelTools(this, () => this.#canModel());
  readonly #sizes = new CadSizes(this, (step, field, back) => this.#model.formulaDestination(step, field, back));
  readonly #stepActions = new StepActions(this);
  readonly #viewport = new CadViewport(this, this.#inspection, this.#repair, this.#measure);
  readonly #menu = new PartMenu(this, this.#inspection);
  readonly #picking = new Picking(this, this.#menu, this.#inspection, this.#repair);
  readonly #bodies = new BodyTree({
    changed: () => this.requestUpdate(),
    focus: this.#picking.focus,
    menu: (event, part) => {
      if (!this.#model.active && !this.#repair.phase) this.#menu.fromList(event, part);
    },
    allows: (part, selection) => this.#allowsPart(part, selection),
    pick: (part) => {
      if (!this.#repair.phase) return this.#model.revolve.pick(part);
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
    return this.#model.extrude.active;
  }
  get shaping() {
    return !!this.#model.solid;
  }
  get sketching() {
    return this.#model.sketch.active;
  }
  get viewBodies() {
    return this.#export.enginePreview ?? this.#model.view(this.drawing?.bodies ?? []);
  }
  get showingEnginePreview() {
    return Boolean(this.#export.enginePreview);
  }
  #canModel(): boolean {
    return (
      !this.#sizes.editing &&
      !this.design?.agent.busy &&
      !this.showingEnginePreview &&
      !this.#repair.phase &&
      !this.#inspection.section &&
      !this.#measure.active
    );
  }

  #allowsPart(part: Picked, selection: Selection) {
    if (this.#model.revolve.choosingEdge) return part.kind === "edge";
    return !this.#model.active && selection.allows(part.kind) && (!this.#repair.phase || this.#repair.allows(part));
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
    this.#model.revolve.reset();
    this.#sizes.reset();
    super.disconnectedCallback();
  }

  protected override willUpdate(changed: PropertyValues) {
    this.#agent.bind(this.runtime, this.design);
    if (changed.has("design") && this.isConnected) {
      this.#model.reset();
      this.#sizes.reset();
      this.#stepActions.close();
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
    if (event.defaultPrevented || this.#stepActions.renaming) return;
    if (this.#dismissDraft(event)) {
      event.preventDefault();
      return;
    }
    if (this.#model.active || this.#sizes.editing || !isPanelShortcut(event)) return;
    event.preventDefault();
    this.#togglePanel();
  };

  #dismissDraft(event: KeyboardEvent) {
    return this.#export.escape(event) || this.#model.escape(event) || this.#sizes.escape(event);
  }

  #togglePanel = () => {
    if (this.hasPanel) {
      this.#sizes.reset();
      this.#stepActions.close();
    }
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
  #touch = () => this.design?.editing?.touch();
  #close = () => this.dispatchEvent(new CustomEvent("cad-close", { bubbles: true }));
  protected override render() {
    const { design, hasPanel } = this;
    if (!design) return nothing;
    const { shown } = design;
    const isSlow = this.#slow.isSlow(shown.isBuilding);
    const modeling = this.#model.active;
    const drafting = modeling || this.#sizes.editing;
    return html`
      ${documentBar(design, () => this.runtime ?? runtimeFor(this.ownerDocument), {
        canSave: this.canSave,
        modeling: drafting,
        open: this.#close,
        save: this.#save,
      })}
      ${editorTools(drafting ? undefined : hasPanel, this.#togglePanel, [...this.#tools(), this.#agent.tool(design, drafting)])}
      <section class="cad-editor-view" aria-label="Design" aria-busy=${shown.isBuilding}>
        <div ?hidden=${this.#model.sketch.coversModel}>
          ${this.#viewport.render()}
          <div class="cad-editor-box-layer">${boxView(this.#picking.box)}</div>
          ${this.#inspection.renderHandle(this.#viewport.view)}
          ${editorPanels({
            design,
            view: this.#viewport.view,
            slow: isSlow,
            drafting,
            bodies: this.#bodies,
            repair: this.#repair,
            model: this.#model,
            sizes: this.#sizes,
            stepActions: this.#stepActions,
            visible: hasPanel,
            sizesVisible: hasPanel && !this.showingEnginePreview,
            canModel: this.#canModel(),
            changed: () => this.requestUpdate(),
            editRevision: this.#edit,
          })}
          ${this.#menu.render()}
          ${this.#stepActions.render()}
          ${this.#export.render()}
          ${this.#agent.view(design, drafting || this.showingEnginePreview, !this.#repair.phase)}
        </div>
        ${this.#model.sketch.render()}
      </section>
      <footer class="cad-editor-status">
        ${this.#status(design, isSlow)}
        <p class="cad-editor-note cad-editor-shortcut">
          <kbd class="cad-editor-key">Shift+H</kbd> ${hasPanel ? "Hide panels" : "Show panels"}
        </p>
        <p class="cad-editor-note">${shown.state.design.units}</p>
      </footer>`;
  }

  #tools() {
    const model = this.#model.toolRow();
    return this.#model.active || this.#sizes.editing ? model : [...model, this.#measure.tool(), this.#export.tool()];
  }
  #status(design: OpenDesign, isSlow: boolean) {
    return this.#model.status() ?? selectionStatus(design, isSlow, this.#picking, this.#inspection, this.#repair);
  }
}
export { CadEditor as element };
