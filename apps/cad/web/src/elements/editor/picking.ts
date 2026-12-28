import type { ViewportBox, ViewportClick, ViewportPoint } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import type { ReactiveController } from "lit";
import { marksOf } from "../../select/marks";
import type { Picked } from "../../select/parts";
import { partsAt, pickAt } from "../../select/pick";
import type { Selection } from "../../select/selection";
import type { CadEditor } from "./editor";
import type { PartMenu } from "./part-menu";
import { boxParts } from "./selection-box";

/** Escape belongs to whatever is open or being typed in first. */
const busy = "input, textarea, select, dialog, [contenteditable]";

type Displayed = Pick<Selection, "models" | "picked" | "pointed" | "wanted"> & {
  readonly view: ViewportView;
  readonly preview: readonly Picked[];
};

const drawInputs = ["view", "models", "picked", "pointed", "wanted", "preview"] as const;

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
  /** What the view shows. */
  #marked: Partial<Displayed> = {};
  #view: ViewportView | undefined;

  constructor(
    private readonly host: CadEditor,
    private readonly menu: PartMenu,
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
    this.#selection?.point(undefined);
  }

  hostUpdated() {
    const view = this.host.querySelector<ViewportView>("viewport-view") ?? undefined;
    const selection = this.#selection;
    if (!view || !selection) return;
    const { models, picked, pointed, wanted } = selection;
    const next: Displayed = { view, models, picked, pointed, wanted, preview: this.#preview };
    if (drawInputs.every((input) => next[input] === this.#marked[input])) return;
    // What is under a resting pointer can be another part of another model now.
    if (models !== this.#marked.models || wanted !== this.#marked.wanted) this.#later();
    this.#view = view;
    this.#marked = next;
    view.marks = marksOf(selection, this.#preview);
  }

  get #selection() {
    return this.host.design?.drawing.selection;
  }

  #partAt(at: ViewportPoint | undefined) {
    const sight = this.#view?.sight;
    const selection = this.#selection;
    return at && sight && selection && pickAt(selection.models, sight, at, selection.wanted);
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
    this.#preview = boxParts(this.#view, selection, this.#box);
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
    const part = this.#partAt(detail);
    this.#selection?.[detail.count > 1 ? "clickAgain" : "click"](part, detail.isShift);
    this.host.requestUpdate();
  };

  #boxed = ({ detail }: CustomEvent<ViewportBox | undefined>) => {
    if (detail && !detail.done) {
      if (!this.#box) this.#show(undefined);
      this.#box = detail;
      this.#later();
    } else {
      if (detail && this.#view && this.#selection) this.#selection.add(boxParts(this.#view, this.#selection, detail));
      this.#box = undefined;
      this.#preview = [];
    }
    this.host.requestUpdate();
  };

  #context = (event: CustomEvent<ViewportPoint>) => {
    const view = this.#view;
    const selection = this.#selection;
    const canvas = view?.querySelector("canvas");
    const sight = view?.sight;
    if (!sight || !canvas || !selection) return;
    const hits = partsAt(selection.models, sight, event.detail);
    const first = hits[0];
    if (!first) return;
    event.preventDefault();
    const { left, top } = canvas.getBoundingClientRect();
    this.menu.open({ x: left + event.detail.x, y: top + event.detail.y, anchor: canvas }, hits, first.body);
  };

  #key = (event: KeyboardEvent) => {
    if (!isClear(event)) return;
    if (this.menu.close()) return event.preventDefault();
    if (!this.#selection?.picked.length) return;
    event.preventDefault();
    this.#selection.clear();
    this.host.requestUpdate();
  };
}
