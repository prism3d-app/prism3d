import type { BodyId, Transform, Vector, ViewBody } from "@prism3d/shared/viewport";
import { html, nothing } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import type { ModelPlacement, PlacementScene } from "../../open/model-placement";
import type { PartRef } from "../../open/part-membership";
import { partKey } from "../../open/part-placements";
import type { PlatePreview } from "../../open/preview";
import type { PreviewOccurrence } from "../../open/preview-selection";
import type { Item } from "../../open/worker-side";
import { composePlacement, correctedBounds } from "../../placement/affine";
import { LayFlatTool, layFlatShortcut } from "./lay-flat-tool";
import { partName } from "./part-dialogs";
import { placementInspector } from "./placement-inspector";
import { placementToolbar, selectionButton, selectionSummary, type Tool } from "./placement-selection-view";
import {
  decorateSelection,
  directMove,
  keepSelected,
  nudgeSelection,
  type PlacementAxis,
  PlacementState,
  selectionBounds,
} from "./placement-state";
import "./placement-overlay.css";

export class PlacementControls {
  readonly lay: LayFlatTool;
  readonly #keys = new Set<string>();
  #selectOnly = (part: PartRef) => {
    this.#keys.clear();
    this.#keys.add(partKey(part));
  };
  #plate: EditorPlateId | undefined;
  #scene: PlacementScene | undefined;
  #mode: Tool = "select";
  #state: PlacementState | undefined;
  #pending:
    | {
        readonly baseline: Vector;
        readonly scene: PlacementScene;
        readonly state: PlacementState;
        readonly transform: Transform;
      }
    | undefined;
  #opener: HTMLElement | undefined;

  constructor(
    private readonly model: ModelPlacement,
    private readonly update: () => void,
  ) {
    this.lay = new LayFlatTool(model, update, this.#selectOnly, this.close);
  }

  sync(plate: EditorPlateId | undefined, preview: PlatePreview | undefined) {
    if (this.#plate !== plate) this.#clear();
    this.#plate = plate;
    this.#scene = preview?.status === "ready" ? preview : undefined;
    this.#pending = this.#activePending;
    if (this.#mode === "lay-flat") this.lay.sync(this.#ready);
    if (!this.#scene || !this.#keys.size) return;
    keepSelected(this.#keys, this.#scene.occurrences);
    if (!this.#keys.size) this.#clear();
  }

  #clear() {
    this.#keys.clear();
    this.#mode = "select";
    this.#state = this.#opener = this.#pending = undefined;
    this.lay.reset();
  }

  get #ready() {
    const plate = this.#plate;
    const scene = this.#scene;
    return plate && scene ? { plate, scene } : undefined;
  }

  get #selected(): readonly PreviewOccurrence[] {
    return this.#scene?.occurrences.filter(({ part }) => this.#keys.has(partKey(part))) ?? [];
  }

  get #sole() {
    const rows = this.#scene?.occurrences;
    return rows?.length === 1 ? rows[0]?.part : undefined;
  }

  get canDuplicate() {
    return !this.pending && (this.#keys.size > 0 || !!this.#sole);
  }
  get state() {
    if (this.#state?.current) return this.#state;
    const ready = this.#ready;
    if (!ready || this.#mode === "select" || this.#mode === "lay-flat") return undefined;
    this.#state = PlacementState.open(this.model, ready.plate, ready.scene, this.#selected, this.#mode);
    return this.#state;
  }

  get summary() {
    return selectionSummary(this.#plate, this.#selected);
  }

  get bounds() {
    return correctedBounds(selectionBounds(this.#selected) ?? null, this.pending) ?? undefined;
  }

  get #activePending() {
    const pending = this.#pending;
    return pending?.scene === this.#scene && pending?.state.current ? pending : undefined;
  }
  get pending() {
    return this.#activePending?.transform;
  }

  #choose(part: PartRef | undefined, append: boolean) {
    const key = part && partKey(part);
    if (!append) this.#keys.clear();
    if (key) this.#keys.has(key) ? this.#keys.delete(key) : this.#keys.add(key);
    this.#state = this.#pending = undefined;
    this.lay.clear();
    this.update();
  }
  copy(plate: EditorPlateId, part?: PartRef) {
    const ready = this.#ready;
    if (ready?.plate !== plate || this.pending) return;
    const target = part ?? (this.#keys.size ? undefined : this.#sole);
    const key = target && partKey(target);
    return this.model.beginCopy(plate, ready.scene, key && !this.#keys.has(key) ? new Set([key]) : this.#keys);
  }

  rowSelection(plate: EditorPlateId, part: PartRef): readonly PartRef[] {
    return this.#plate === plate && this.#keys.has(partKey(part)) ? this.#selected.map((entry) => entry.part) : [part];
  }

  partAt(body: BodyId | undefined) {
    const index = this.#scene?.bodies.findIndex(({ id }) => id === body) ?? -1;
    return this.#scene?.occurrences.find(({ start, end }) => start <= index && index < end)?.part;
  }
  pick(body: BodyId | undefined, append: boolean) {
    this.#choose(this.partAt(body), append);
  }
  beginDrag(body: BodyId) {
    const ready = this.#ready;
    const part = this.partAt(body);
    if (!ready || !part) return;
    if (!this.#keys.has(partKey(part))) this.#choose(part, false);
    const active = this.#mode === "move" ? this.state : undefined;
    const state = active ?? PlacementState.open(this.model, ready.plate, ready.scene, this.#selected, "move");
    if (!state) return;
    const submit = (values: Vector) => this.#apply(state, ready.scene, values);
    return directMove(state, () => this.#scene === ready.scene, submit);
  }

  row(plate: EditorPlateId, item: Item, description?: string) {
    const part = item.ref;
    if (!part || plate !== this.#plate) return;
    const key = partKey(part);
    const name = partName(item);
    const selected = this.#keys.has(key);
    const enabled = this.#scene?.occurrences.some((entry) => partKey(entry.part) === key);
    return selectionButton(name, selected, !!enabled, (event) => this.#choose(part, event.shiftKey), description);
  }

  tools(duplicate?: ReturnType<typeof html>) {
    if (!this.#scene?.occurrences.length) return nothing;
    const mode = this.lay.face?.message ? "select" : this.#mode;
    return placementToolbar(mode, (tool, event) => this.#tool(tool, event), duplicate);
  }

  panel() {
    if (this.#mode === "lay-flat") return this.lay.panel();
    const summary = this.summary;
    if (!summary && this.#mode !== "select" && this.#scene?.occurrences.length) {
      return html`<div class="slicer-page-placement-overlay">
        <p class="slicer-page-notice" role="status">Select a part to ${this.#mode}.</p>
      </div>`;
    }
    const state = this.state;
    if (!summary || !state) return nothing;
    const view = { ...summary, values: state.values };
    return html`<div class="slicer-page-placement-overlay">${placementInspector(
      state.mode === "scale"
        ? { ...view, mode: state.mode, dimensionsMm: state.dimensionsMm, uniform: state.uniform }
        : { ...view, mode: state.mode },
      this,
    )}</div>`;
  }

  #tool(tool: Tool, event: Event) {
    this.#mode = tool;
    this.lay.reset();
    const sole = this.#sole;
    if (tool !== "select" && !this.#keys.size && sole) this.#keys.add(partKey(sole));
    this.#opener = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined;
    this.#state = undefined;
    if (tool === "lay-flat") this.lay.sync(this.#ready);
    this.update();
  }

  close = () => {
    this.#mode = "select";
    this.#state = undefined;
    this.lay.reset();
    this.#opener?.focus();
    this.#opener = undefined;
    this.update();
  };

  key(event: KeyboardEvent) {
    if (event.defaultPrevented) return false;
    if (event.key === "Escape" && this.#mode !== "select") {
      this.close();
      event.preventDefault();
      return true;
    }
    if (layFlatShortcut(event)) return true;
    return this.#mode === "move" && nudgeSelection(event, this.state, this.commitGesture);
  }

  commit = (axis: PlacementAxis, value: number) => {
    const state = this.state;
    if (state) this.commitGesture(state.with(axis, value));
    else this.update();
  };

  commitGesture = (values: Vector) => {
    const state = this.state;
    const scene = this.#scene;
    if (state && scene) this.#apply(state, scene, values);
  };

  #apply(state: PlacementState, scene: PlacementScene, values: Vector) {
    const baseline = this.#pending?.state === state ? this.#pending.baseline : state.values;
    const transform = state.preview(values, baseline);
    if (transform && state.apply(values)) this.#pending = { baseline, scene, state, transform };
    this.update();
  }

  reset = () => {
    const state = this.state;
    if (state) this.commitGesture(state.start);
  };

  setUniform = (uniform: boolean) => {
    const state = this.state;
    if (state) state.uniform = uniform;
    this.update();
  };

  decorate(scene: PlacementScene, draft?: Transform): readonly ViewBody[] {
    if (!this.#keys.size) return scene.bodies;
    const pending = this.pending;
    const transform = draft && pending ? composePlacement(draft, pending) : (draft ?? pending);
    return decorateSelection(scene, this.#selected, transform);
  }
}
