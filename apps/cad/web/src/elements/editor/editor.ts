import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, type PropertyValues } from "lit";
import type { Step } from "../../design/design";
import type { OpenDesign } from "../../open/open-design";
import type { PartKind } from "../../select/parts";
import { BodyTree } from "./bodies";
import { documentBar, editorTools } from "./document-bar";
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
import { visibilityButton } from "./visibility-button";
import "./editor.css";

const typing = "input, textarea, select, [contenteditable]";

function isPanelShortcut({ key, shiftKey, ctrlKey, altKey, metaKey, repeat, target }: KeyboardEvent) {
  if (key !== "H" || !shiftKey || ctrlKey || altKey || metaKey || repeat) return false;
  return !(target instanceof Element && target.closest(typing));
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
  readonly #repair = new FaceRepair(this);
  readonly #inspection = new CadInspection(this);
  readonly #measure = new CadMeasure(this, () => !this.#repair.phase && !this.#inspection.section);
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
    return this.#repair.drawing ?? this.design?.drawing;
  }

  get extruding() {
    return this.#extrude.active;
  }
  get sketching() {
    return this.#sketch.active;
  }
  get viewBodies() {
    return this.#extrude.viewBodies(this.drawing?.bodies ?? []);
  }
  get viewSketches() {
    const { design } = this;
    if (design && !this.extruding && !this.sketching && !this.#repair.phase)
      return design.sketches.visible(design.shown.state.design.steps);
    return [];
  }
  #canModel() {
    return !this.#repair.phase && !this.#inspection.section && !this.#measure.active;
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
      this.#inspection.reset();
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
    if (event.defaultPrevented) return;
    if (this.#sketch.escape(event) || this.#extrude.escape(event)) {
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
          ${hasPanel || this.extruding ? this.#panel(design) : nothing}
          ${this.extruding ? this.#extrude.render(this.#viewport.view) : messages(design, isSlow, this.#edit, this.#repair)}
          ${this.#menu.render()}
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
    return [this.#sketch.tool(), this.#extrude.tool(), this.#measure.tool()];
  }

  #status(design: OpenDesign, isSlow: boolean) {
    if (this.#sketch.active) return this.#sketch.status();
    if (this.extruding) return this.#extrude.status();
    return selectionStatus(design, isSlow, this.#picking, this.#inspection, this.#repair);
  }

  #panel(design: OpenDesign) {
    const preview = this.#repair.drawing;
    const rows = this.#bodies.rows(
      design.shown,
      preview ?? design.drawing,
      preview?.bodies.map(({ id }) => id),
    );
    return panel(
      design.shown,
      rows,
      this.#repair.phase ? this.#repair.offer?.step : undefined,
      (step) => (this.extruding || this.sketching ? undefined : this.#stepAction(step)),
      (step) => this.#sketchVisibility(design, step),
    );
  }

  #sketchVisibility({ sketches }: OpenDesign, step: Step) {
    if (this.extruding || this.sketching || this.#repair.phase || !sketches.has(step)) return undefined;
    return visibilityButton(step.name, sketches.isHidden(step.id), () => {
      sketches.toggle(step.id);
      this.requestUpdate();
    });
  }

  #stepAction(step: Parameters<CadSketch["canEdit"]>[0]) {
    if (this.#sketch.canEdit(step)) return () => this.#sketch.edit(step);
    if (this.#extrude.canEdit(step)) return () => this.#extrude.edit(step);
    return undefined;
  }
}

export { CadEditor as element };
