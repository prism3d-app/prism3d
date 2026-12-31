import { NO_MARKS, type Sight } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import { center } from "../../../../../../shared/web/src/viewport/geometry";
import type { PlacementScene } from "../../open/model-placement";
import type { FacePixel, FacePlacement } from "../../placement/face-placement";
import type { PlacementControls } from "./placement-controls";
import { plainKey } from "./placement-keys";

type Phase = "aim" | "confirm" | "refused" | undefined;
const arrows = { ArrowLeft: [-8, 0], ArrowRight: [8, 0], ArrowUp: [0, -8], ArrowDown: [0, 8] } as const;
const inside = (point: number, start: number, end: number) => Math.max(start, Math.min(end, point));

function phaseOf(face: FacePlacement | undefined): Phase {
  if (!face) return undefined;
  return face.message ? "refused" : face.chosen ? "confirm" : "aim";
}

/** Aim, pick and confirm all use the viewport's orthographic sight. A cursor is not a geometry fallback. */
export class ViewportFacePick {
  readonly #cursor: HTMLElement;
  readonly #listeners = new AbortController();
  #controls: PlacementControls | undefined;
  #face: FacePlacement | undefined;
  #aim: FacePixel | undefined;
  #displayed: PlacementScene | undefined;
  #phase: Phase;
  #pointer: FacePixel | undefined;
  #frame: number | undefined;

  constructor(private readonly view: ViewportView) {
    this.#cursor = view.ownerDocument.createElement("span");
    this.#cursor.className = "slicer-page-lay-flat-cursor";
    this.#cursor.setAttribute("data-lay-flat-cursor", "");
    this.#cursor.setAttribute("aria-hidden", "true");
    this.#cursor.hidden = true;
    view.append(this.#cursor);
    const { signal } = this.#listeners;
    view.addEventListener("pointermove", this.#hover, { signal });
    view.addEventListener("pointerout", this.#leave, { signal });
    view.addEventListener("viewport-camera", this.#camera, { signal });
  }

  sync(controls: PlacementControls | undefined, displayed: PlacementScene | undefined) {
    const face = controls?.lay.face;
    const phase = phaseOf(face);
    this.#controls = controls;
    this.#displayed = displayed;
    if (face || this.#face) this.view.marks = face && face.scene === displayed ? face.marks : NO_MARKS;
    if (face !== this.#face || phase !== this.#phase) this.#focus(phase);
    this.#face = face;
    this.#phase = phase;
    this.#paintCursor();
  }

  #focus(phase: Phase) {
    if (phase === "aim") {
      this.#aim = this.#pointer = undefined;
      const active = this.view.ownerDocument.activeElement;
      if (active instanceof Element && active.closest("[data-lay-on-face-mode]")) return;
      this.view.querySelector("canvas")?.focus();
    } else if (phase === "refused") {
      this.view.parentElement?.querySelector<HTMLElement>("[data-lay-flat-again]")?.focus();
    }
  }

  pick(sight: Sight, pixel: FacePixel) {
    if (!this.#face) return false;
    this.#aim = undefined;
    if (this.#phase !== "refused" && !this.view.querySelector(".viewport-view-notice"))
      this.#controls?.lay.choose(sight, pixel, this.#displayed);
    return true;
  }

  key(event: KeyboardEvent) {
    if (!plainKey(event) || event.shiftKey || this.view.querySelector(".viewport-view-notice")) return;
    const handled = this.#phase === "confirm" ? this.#confirmKey(event) : this.#phase === "aim" && this.#aimKey(event);
    if (handled) event.preventDefault();
  }

  #confirmKey(event: KeyboardEvent) {
    if (event.key !== "Enter") return false;
    if (!event.repeat) this.#controls?.lay.confirm();
    return true;
  }

  #aimKey(event: KeyboardEvent) {
    const sight = this.view.sight;
    const canvas = this.view.querySelector("canvas");
    const arrow = Object.hasOwn(arrows, event.key) ? arrows[event.key as keyof typeof arrows] : undefined;
    if (!sight || !canvas || (!arrow && event.key !== " ")) return false;
    const at = this.#aim ?? this.#start(sight, canvas);
    if (arrow) this.#move(canvas, sight, { x: at.x + arrow[0], y: at.y + arrow[1] });
    else if (!event.repeat) this.pick(sight, at);
    return true;
  }

  #start(sight: Sight, canvas: HTMLCanvasElement): FacePixel {
    const { left = 0, right = 0 } = this.view.insets;
    const width = canvas.clientWidth;
    const bounds = this.#controls?.bounds;
    const [x, y] = bounds ? sight.place(center(bounds)) : [(width + left - right) / 2, canvas.clientHeight / 2];
    return this.#clamp(canvas, { x, y });
  }

  #clamp(canvas: HTMLCanvasElement, { x, y }: FacePixel): FacePixel {
    const { left = 0, right = 0 } = this.view.insets;
    return { x: inside(x, left, canvas.clientWidth - right), y: inside(y, 0, canvas.clientHeight) };
  }

  #move(canvas: HTMLCanvasElement, sight: Sight, at: FacePixel) {
    this.#aim = this.#clamp(canvas, at);
    this.#showAim(sight, this.#aim);
    this.#paintCursor();
  }

  #paintCursor() {
    const at = this.#phase === "aim" ? this.#aim : undefined;
    this.#cursor.hidden = !at;
    if (!at) return;
    this.#cursor.style.left = `${at.x}px`;
    this.#cursor.style.top = `${at.y}px`;
  }

  #hover = (event: PointerEvent) => {
    if (this.#phase !== "aim" || event.buttons || !(event.target instanceof HTMLCanvasElement)) return;
    this.#aim = undefined;
    this.#paintCursor();
    this.#pointer = { x: event.offsetX, y: event.offsetY };
    this.#frame ??= requestAnimationFrame(() => {
      this.#frame = undefined;
      if (this.#phase === "aim" && this.view.sight) this.#showAim(this.view.sight, this.#pointer);
    });
  };

  #leave = (event: PointerEvent) => {
    if (this.#phase !== "aim" || !(event.target instanceof HTMLCanvasElement)) return;
    this.#pointer = undefined;
    if (this.view.sight) this.#showAim(this.view.sight, this.#aim);
  };

  #camera = () => {
    if (this.#phase === "aim" && this.view.sight) this.#showAim(this.view.sight, this.#aim);
  };

  #showAim(sight: Sight, at: FacePixel | undefined) {
    const face = this.#face;
    if (!face || face.scene !== this.#displayed || this.view.querySelector(".viewport-view-notice")) return;
    face.aim(sight, at);
    this.view.marks = face.marks;
  }

  dispose() {
    this.#listeners.abort();
    if (this.#frame !== undefined) cancelAnimationFrame(this.#frame);
    this.#cursor.remove();
  }
}
