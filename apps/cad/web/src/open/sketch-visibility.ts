import { bodyId, type ViewBody } from "@prism3d/shared/viewport";
import { isStepId, type Step } from "../design/design";

const ink = [0.45, 0.76, 1] as const;

/** Like body visibility, IDs stay hidden through rebuilds and undo while this design is open. */
export class SketchVisibility {
  readonly #hidden = new Set<string>();
  #outlines = new Map<string, ViewBody>();
  #steps: readonly Step[] | undefined;
  #visible: readonly ViewBody[] = [];

  receive(outlines: unknown) {
    if (!(outlines instanceof Map)) return;
    const entries: ReadonlyMap<unknown, unknown> = outlines;
    const next = new Map<string, ViewBody>();
    for (const [id, points] of entries) {
      if (!isStepId(id) || !isLineBuffer(points)) return;
      next.set(id, { id: bodyId(id), geometry: { points, lines: true }, color: ink });
    }
    this.#outlines = next;
    this.#steps = undefined;
  }

  has(step: Step) {
    return step.enabled && this.#outlines.has(step.id);
  }

  isHidden(id: string) {
    return this.#hidden.has(id);
  }

  toggle(id: string) {
    if (!this.#hidden.delete(id)) this.#hidden.add(id);
    this.#steps = undefined;
  }

  visible(steps: readonly Step[]) {
    if (steps !== this.#steps) {
      this.#steps = steps;
      this.#visible = steps.flatMap((step) => {
        const outline = step.enabled && !this.isHidden(step.id) && this.#outlines.get(step.id);
        return outline ? [outline] : [];
      });
    }
    return this.#visible;
  }
}

function isLineBuffer(points: unknown): points is Float32Array {
  return (
    points instanceof Float32Array && points.length > 0 && points.length % 6 === 0 && points.every(Number.isFinite)
  );
}
