import type { Sight } from "@prism3d/shared/viewport";
import { nothing } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import type { ModelPlacement, PlacementScene } from "../../open/model-placement";
import type { PartRef } from "../../open/part-membership";
import { type FacePixel, FacePlacement } from "../../placement/face-placement";
import { layFlatPanel } from "./lay-flat-panel";

type Scope = { readonly plate: EditorPlateId; readonly scene: PlacementScene };

export function plainKey(event: KeyboardEvent) {
  return !event.defaultPrevented && !event.altKey && !event.ctrlKey && !event.metaKey;
}

export function layFlatShortcut(event: KeyboardEvent) {
  if (!plainKey(event) || event.key.toLowerCase() !== "f" || event.repeat) return false;
  const target = event.target;
  if (!(target instanceof Element) || !target.closest("viewport-view canvas,.slicer-page-placement-toggle"))
    return false;
  const button = target.closest("slicer-page")?.querySelector<HTMLButtonElement>('[data-placement-tool="lay-flat"]');
  if (!button) return false;
  button.click();
  event.preventDefault();
  return true;
}

/** Temporary face choice, with no preview transforms and no history of its own. */
export class LayFlatTool {
  #face: FacePlacement | undefined;
  #laid = false;

  constructor(
    private readonly model: ModelPlacement,
    private readonly update: () => void,
    private readonly select: (part: PartRef) => void,
    private readonly close: () => void,
  ) {}

  get face() {
    return this.#face;
  }

  sync(scope: Scope | undefined) {
    if (!scope) {
      this.#face = undefined;
      return;
    }
    const face = this.face;
    if (face?.scene === scope.scene) {
      if (!face.current) face.stale();
      return;
    }
    this.#face = new FacePlacement(this.model, scope.plate, scope.scene);
    if (face?.chosen || face?.message === "stale") this.#face.stale();
  }

  clear() {
    this.face?.clear();
    this.#laid = false;
  }

  reset() {
    this.#face = undefined;
    this.#laid = false;
  }

  get status() {
    if (this.#laid) return "Face laid flat.";
    return this.face && !this.face.chosen && !this.face.message
      ? "Choose a highlighted face. On the 3D plate, use arrows to aim and Space to pick."
      : undefined;
  }

  choose(sight: Sight, pixel: FacePixel, displayed: PlacementScene | undefined) {
    const face = this.face;
    if (!face) return;
    if (face.scene === displayed) face.choose(sight, pixel);
    else face.stale();
    if (face.chosen) this.select(face.chosen.part);
    this.update();
  }

  confirm = () => {
    if (!this.face?.chosen) return;
    if (this.face.confirm()) {
      this.close();
      this.#laid = true;
    }
    this.update();
  };

  #again = () => {
    this.clear();
    this.update();
  };

  panel() {
    const face = this.face;
    return face && (face.chosen || face.message) ? layFlatPanel(face, this.confirm, this.#again, this.close) : nothing;
  }
}
