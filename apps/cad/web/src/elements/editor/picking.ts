import type { ViewportClick, ViewportPoint } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import type { ReactiveController } from "lit";
import { marksOf } from "../../select/marks";
import { pickAt } from "../../select/pick";
import type { Selection } from "../../select/selection";
import type { CadEditor } from "./editor";

/** Escape belongs to whatever is open or being typed in first. */
const busy = "input, textarea, select, dialog, [contenteditable]";

function isClear({ key, target, defaultPrevented }: KeyboardEvent) {
  return key === "Escape" && !defaultPrevented && !(target instanceof Element && target.closest(busy));
}

/** Turns where the pointer is in the view into what is selected, and shows it there. */
export class Picking implements ReactiveController {
  #at: ViewportPoint | undefined;
  #frame: number | undefined;
  #isMoving = false;
  /** What the view shows. */
  #marked: Partial<Pick<Selection, "models" | "picked" | "pointed">> = {};
  #view: ViewportView | undefined;

  constructor(private readonly host: CadEditor) {
    host.addEventListener("viewport-point", this.#point);
    host.addEventListener("viewport-click", this.#click);
    host.addEventListener("viewport-motion", this.#motion);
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
    this.#selection?.point(undefined);
  }

  hostUpdated() {
    const view = this.host.querySelector<ViewportView>("viewport-view") ?? undefined;
    const selection = this.#selection;
    if (!view || !selection) return;
    const { models, picked, pointed } = selection;
    const isShown = view === this.#view && picked === this.#marked.picked && pointed === this.#marked.pointed;
    if (isShown && models === this.#marked.models) return;
    // What is under a resting pointer can be another part of another model now.
    if (models !== this.#marked.models) this.#later();
    this.#view = view;
    this.#marked = { models, picked, pointed };
    view.marks = marksOf(selection);
  }

  get #selection() {
    return this.host.design?.drawing.selection;
  }

  #partAt(at: ViewportPoint | undefined) {
    const sight = this.#view?.sight;
    return at && sight && pickAt(this.#selection?.models ?? [], sight, at);
  }

  /** At most once for each picture: a mouse can report its place far more often. */
  #later() {
    if (!this.#at || this.#isMoving) return;
    this.#frame ??= requestAnimationFrame(() => {
      this.#frame = undefined;
      if (!this.#isMoving) this.#show(this.#at);
    });
  }

  #show(at: ViewportPoint | undefined) {
    if (this.#selection?.point(this.#partAt(at))) this.host.requestUpdate();
  }

  #point = ({ detail }: CustomEvent<ViewportPoint | undefined>) => {
    this.#at = detail ?? undefined;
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
    this.#selection?.[detail.count === 2 ? "clickAgain" : "click"](part, detail.isShift);
    this.host.requestUpdate();
  };

  #key = (event: KeyboardEvent) => {
    if (!isClear(event) || !this.#selection?.picked.length) return;
    event.preventDefault();
    this.#selection.clear();
    this.host.requestUpdate();
  };
}
