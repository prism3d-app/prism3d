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
import { partName } from "./part-dialogs";
import { placementInspector } from "./placement-inspector";
import {
  decorateSelection,
  nudgeDirection,
  type PlacementAxis,
  PlacementState,
  selectionBounds,
} from "./placement-state";
import "./placement-overlay.css";

const tools = ["select", "move", "rotate", "scale"] as const;
type Tool = (typeof tools)[number];
const labels: Record<Tool, string> = { select: "Select", move: "Move", rotate: "Rotate", scale: "Scale" };

export class PlacementControls {
  readonly #keys = new Set<string>();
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
  ) {}

  sync(plate: EditorPlateId | undefined, preview: PlatePreview | undefined) {
    if (this.#plate !== plate) this.#clear();
    this.#plate = plate;
    this.#scene = preview?.status === "ready" ? preview : undefined;
    this.#syncPending();
    if (!this.#scene) return;
    const available = new Set(this.#scene.occurrences.map(({ part }) => partKey(part)));
    const selected = this.#keys.size;
    for (const key of this.#keys) if (!available.has(key)) this.#keys.delete(key);
    if (selected && !this.#keys.size) this.#clear();
  }

  #clear() {
    this.#keys.clear();
    this.#mode = "select";
    this.#state = this.#opener = this.#pending = undefined;
  }

  #syncPending() {
    const pending = this.#pending;
    if (pending && (pending.scene !== this.#scene || !pending.state.current)) this.#pending = undefined;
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
    if (!ready || this.#mode === "select") return undefined;
    this.#state = PlacementState.open(this.model, ready.plate, ready.scene, this.#selected, this.#mode);
    return this.#state;
  }

  get summary() {
    const selected = this.#selected;
    const first = selected[0];
    if (!first) return undefined;
    return {
      selectionTitle: partName({ name: first.name, index: first.part.index, ref: first.part }),
      selectionCount: selected.length,
      selectionKey: `${this.#plate ?? ""}/${selected.map(({ part }) => partKey(part)).join(",")}`,
    };
  }

  get bounds() {
    return correctedBounds(selectionBounds(this.#selected) ?? null, this.pending) ?? undefined;
  }

  get pending() {
    return this.#pending?.state.current ? this.#pending.transform : undefined;
  }

  #choose(part: PartRef | undefined, append: boolean) {
    const key = part && partKey(part);
    if (!append) this.#keys.clear();
    if (key) this.#keys.has(key) ? this.#keys.delete(key) : this.#keys.add(key);
    this.#state = this.#pending = undefined;
    this.update();
  }
  copy(plate: EditorPlateId, part?: PartRef) {
    const ready = this.#ready;
    if (ready?.plate !== plate || this.pending) return;
    const target = part ?? (this.#keys.size ? undefined : this.#sole);
    const key = target && partKey(target);
    return this.model.beginCopy(plate, ready.scene, key && !this.#keys.has(key) ? new Set([key]) : this.#keys);
  }
  pick(body: BodyId | undefined, append: boolean) {
    const index = this.#scene?.bodies.findIndex(({ id }) => id === body) ?? -1;
    const occurrence = this.#scene?.occurrences.find(({ start, end }) => start <= index && index < end);
    this.#choose(occurrence?.part, append);
  }

  row(plate: EditorPlateId, item: Item) {
    const part = item.ref;
    if (!part || plate !== this.#plate) return;
    const key = partKey(part);
    const name = partName(item);
    const selected = this.#keys.has(key);
    const enabled = this.#scene?.occurrences.some((entry) => partKey(entry.part) === key);
    return html`<button type="button" class="slicer-page-part-select" aria-label=${`Select ${name}`}
      aria-pressed=${selected} ?disabled=${!enabled} @click=${(event: MouseEvent) => this.#choose(part, event.shiftKey)}>
      <span aria-hidden="true">${selected ? "●" : "○"}</span> <bdi>${name}</bdi></button>`;
  }

  tools(duplicate?: ReturnType<typeof html>) {
    if (!this.#scene?.occurrences.length) return nothing;
    return html`<div class="slicer-page-placement-tools" role="group" aria-label="Part placement">
      ${tools.map(
        (
          tool,
        ) => html`<button type="button" class="chip slicer-page-placement-toggle" aria-pressed=${this.#mode === tool}
          @click=${(event: Event) => this.#tool(tool, event)}>
          ${labels[tool]}</button>`,
      )}${duplicate}</div>`;
  }

  panel() {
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
    const sole = this.#sole;
    if (tool !== "select" && !this.#keys.size && sole) this.#keys.add(partKey(sole));
    this.#opener = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined;
    this.#state = undefined;
    this.update();
  }

  close = () => {
    this.#mode = "select";
    this.#state = undefined;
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
    return this.#mode === "move" && this.#nudge(event);
  }

  #nudge(event: KeyboardEvent) {
    const direction = nudgeDirection(event);
    if (!direction) return false;
    const [axis, sign] = direction;
    const state = this.state;
    if (!state) return false;
    event.preventDefault();
    if (event.repeat) return true;
    const current = state.values[axis === "x" ? 0 : 1];
    this.commitGesture(state.with(axis, current + sign * (event.shiftKey ? 10 : 1)));
    return true;
  }

  commit = (axis: PlacementAxis, value: number) => {
    const state = this.state;
    if (state) this.commitGesture(state.with(axis, value));
    else this.update();
  };

  commitGesture = (values: Vector) => {
    const state = this.state;
    const scene = this.#scene;
    if (!state || !scene) return;
    const baseline = this.#pending?.state === state ? this.#pending.baseline : state.values;
    const transform = state.preview(values, baseline);
    if (transform && state.apply(values)) this.#pending = { baseline, scene, state, transform };
    this.update();
  };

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
