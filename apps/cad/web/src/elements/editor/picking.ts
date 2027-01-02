import {
  NO_MARKS,
  type ViewBody,
  type ViewportBox,
  type ViewportClick,
  type ViewportPoint,
} from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import type { ReactiveController } from "lit";
import { sketchStrokes } from "../../open/sketch-visibility";
import type { InspectionAppearance } from "../../section/appearance";
import { marksOf } from "../../select/marks";
import type { Picked } from "../../select/parts";
import { partsAt, pickAt } from "../../select/pick";
import type { Selection } from "../../select/selection";
import type { CadEditor } from "./editor";
import type { FaceRepair } from "./face-repair";
import type { CadInspection } from "./inspection";
import type { PartMenu } from "./part-menu";
import { boxParts } from "./selection-box";

/** Escape belongs to whatever is open or being typed in first. */
const busy = "input, textarea, select, dialog, [contenteditable]";

type Displayed = Pick<Selection, "models" | "picked" | "pointed" | "wanted"> & {
  readonly view: ViewportView;
  readonly preview: readonly Picked[];
  readonly appearance: InspectionAppearance;
  readonly scene: readonly ViewBody[];
};

const drawInputs = ["view", "models", "picked", "pointed", "wanted", "preview", "appearance", "scene"] as const;

function isClear({ key, target, defaultPrevented }: KeyboardEvent) {
  return key === "Escape" && !defaultPrevented && !(target instanceof Element && target.closest(busy));
}

/** Turns where the pointer is in the view into what is selected, and shows it there. */
export class Picking implements ReactiveController {
  #at: ViewportPoint | undefined;
  #frame: number | undefined;
  #isMoving = false;
  #box: ViewportBox | undefined;
  #preview: readonly Picked[] = [];
  #focus: { readonly models: Selection["models"]; readonly part: Picked } | undefined;
  /** What the view shows. */
  #marked: Partial<Displayed> = {};
  #view: ViewportView | undefined;

  constructor(
    private readonly host: CadEditor,
    private readonly menu: PartMenu,
    private readonly inspection: CadInspection,
    private readonly repair: FaceRepair,
  ) {
    host.addEventListener("viewport-point", this.#point);
    host.addEventListener("viewport-click", this.#click);
    host.addEventListener("viewport-motion", this.#motion);
    host.addEventListener("viewport-box", this.#boxed);
    host.addEventListener("viewport-context", this.#context);
  }

  get box() {
    return this.#box;
  }

  get focused() {
    const selection = this.#selection;
    const focus = this.#focus;
    if (!this.host.hasPanel || !focus || focus.models !== selection?.models) return undefined;
    return !selection.pointed && selection.allows(focus.part.kind) ? focus.part : undefined;
  }

  focus = (part: Picked | undefined) => {
    const selection = this.#selection;
    if (part) selection?.point(undefined);
    const models = selection?.models;
    this.#focus = part && models ? { models, part } : undefined;
    this.host.requestUpdate();
  };

  hostConnected() {
    this.host.ownerDocument.addEventListener("keydown", this.#key);
  }

  hostDisconnected() {
    this.host.ownerDocument.removeEventListener("keydown", this.#key);
    if (this.#frame !== undefined) cancelAnimationFrame(this.#frame);
    this.#frame = undefined;
    this.#at = undefined;
    this.#isMoving = false;
    this.#box = undefined;
    this.#preview = [];
    this.#focus = undefined;
    this.#selection?.point(undefined);
  }

  hostUpdated() {
    const view = this.host.querySelector<ViewportView>("viewport-view") ?? undefined;
    if (this.host.shaping || this.host.showingEnginePreview) {
      if (view && this.#marked.view) {
        view.marks = NO_MARKS;
        this.#marked = {};
      }
      return;
    }
    const selection = this.#selection;
    if (!view || !selection) return;
    const { models, picked, wanted } = selection;
    const pointed = this.focused ?? selection.pointed;
    const appearance = this.inspection.appearance;
    const { bodies: scene } = view;
    const next: Displayed = { view, models, picked, pointed, wanted, preview: this.#preview, appearance, scene };
    if (drawInputs.every((input) => next[input] === this.#marked[input])) return;
    // What is under a resting pointer can be another part of another model now.
    this.#follow(next);
    this.#view = view;
    this.#marked = next;
    const marks = marksOf(next, this.#preview);
    view.marks = {
      ...marks,
      strokes: [...sketchStrokes(next.scene), ...marks.strokes, ...(appearance.outlines ?? [])],
    };
  }

  #follow({ models, wanted, appearance }: Displayed) {
    if (models !== this.#marked.models || wanted !== this.#marked.wanted || appearance !== this.#marked.appearance)
      this.#later();
  }

  get #selection() {
    const { historyPreview } = this.host;
    return (historyPreview.active ? historyPreview.drawing : this.host.drawing)?.selection;
  }
  #partAt(at: ViewportPoint | undefined) {
    const sight = this.#view?.sight;
    const selection = this.#selection;
    if (!at || !sight || !selection) return undefined;
    const wanted = this.host.historyPreview.active || this.inspection.section ? "face" : selection.wanted;
    const part = pickAt(selection.models, sight, at, wanted, this.inspection.appearance);
    return this.#canPointAt(part) ? part : undefined;
  }

  #canPointAt(part: Picked | undefined) {
    if (this.host.historyPreview.active) return this.host.historyPreview.allowsFace(part);
    if (this.repair.phase) return this.repair.allows(part);
    return !this.inspection.section || this.inspection.canStartAt(part);
  }

  /** At most once for each picture: a mouse can report its place far more often. */
  #later() {
    if ((!this.#at && !this.#box) || this.#isMoving) return;
    this.#frame ??= requestAnimationFrame(() => {
      this.#frame = undefined;
      this.#refresh();
    });
  }

  #refresh() {
    if (this.#isMoving || this.menu.isOpen) return;
    const selection = this.#selection;
    if (!this.#box || !this.#view || !selection) return this.#show(this.#at);
    this.#preview = boxParts(this.#view, selection, this.#box, this.inspection.appearance);
    this.host.requestUpdate();
  }

  #show(at: ViewportPoint | undefined) {
    if (this.#selection?.point(this.#partAt(at))) this.host.requestUpdate();
  }

  #point = ({ detail }: CustomEvent<ViewportPoint | undefined>) => {
    this.#at = detail ?? undefined;
    if (this.menu.isOpen || this.#box) return;
    if (detail) this.#later();
    else this.#show(undefined);
  };

  /** Nothing is pointed at while the model moves under the pointer. */
  #motion = ({ detail }: CustomEvent<boolean>) => {
    this.#isMoving = detail === true;
    if (detail) this.#show(undefined);
    else this.#later();
  };

  #click = ({ detail }: CustomEvent<ViewportClick>) => {
    if (this.host.sketching || this.host.shaping) return;
    const part = this.#partAt(detail);
    if (this.repair.phase) {
      this.repair.pick(part);
      return;
    }
    if (this.inspection.section) {
      this.inspection.startAt(part);
      return;
    }
    this.#selection?.[detail.count > 1 ? "clickAgain" : "click"](part, detail.isShift);
    this.host.requestUpdate();
  };

  #boxed = ({ detail }: CustomEvent<ViewportBox | undefined>) => {
    if (detail && !detail.done) {
      if (!this.#box) this.#show(undefined);
      this.#box = detail;
      this.#later();
    } else {
      if (detail && this.#view && this.#selection)
        this.#selection.add(boxParts(this.#view, this.#selection, detail, this.inspection.appearance));
      this.#box = undefined;
      this.#preview = [];
    }
    this.host.requestUpdate();
  };

  #context = (event: CustomEvent<ViewportPoint>) => {
    if (this.host.historyPreview.active || this.repair.phase || this.host.sketching || this.host.shaping) return;
    const view = this.#view;
    const selection = this.#selection;
    const canvas = view?.querySelector("canvas");
    const sight = view?.sight;
    if (!sight || !canvas || !selection) return;
    const hits = partsAt(selection.models, sight, event.detail, this.inspection.appearance);
    const first = hits[0];
    if (!first) return;
    event.preventDefault();
    const { left, top } = canvas.getBoundingClientRect();
    this.menu.open({ x: left + event.detail.x, y: top + event.detail.y, anchor: canvas }, hits, first.body);
  };

  #key = (event: KeyboardEvent) => {
    if (this.host.historyPreview.active || this.host.sketching || this.host.shaping || !isClear(event)) return;
    if (this.#closeTool() || this.#clearSelection()) event.preventDefault();
  };

  #closeTool() {
    return this.menu.close() || this.repair.cancel() || this.inspection.escape();
  }

  #clearSelection() {
    const selection = this.#selection;
    if (!selection) return false;
    if (selection.picked.length) selection.clear();
    else if (selection.measuring) {
      selection.measure(false);
      this.host.querySelector<HTMLElement>(".cad-editor-measure-tool")?.focus();
    } else return false;
    this.host.requestUpdate();
    return true;
  }
}
