import type { ViewBody } from "@prism3d/shared/viewport";
import type { ViewportView } from "@prism3d/shared/viewport-view";
import type { Step } from "../../design/design";
import { sketchInputOf } from "../../sketch/sketch";
import type { CadEditor } from "./editor";
import { CadExtrude } from "./extrude";
import { depthFieldId, twoSideLabels } from "./extrude-extent";
import { CadRevolve } from "./revolve";
import type { SizeDestination } from "./sizes-card";
import { CadSketch } from "./sketch";
import { editableSizeField } from "./sketch-controls";

/** Only one of the sketch and solid tools can own temporary editor interaction. */
export class ModelTools {
  readonly sketch: CadSketch;
  readonly extrude: CadExtrude;
  readonly revolve: CadRevolve;

  constructor(host: CadEditor, canModel: () => boolean) {
    this.sketch = new CadSketch(host, () => !this.solid && (canModel() || !!host.historyPreview.insertion));
    this.extrude = new CadExtrude(
      host,
      () => !this.sketch.active && !this.revolve.active && canModel(),
      this.sketch.edit,
    );
    this.revolve = new CadRevolve(host, () => !this.sketch.active && !this.extrude.active && canModel());
  }

  get solid() {
    return this.extrude.active ? this.extrude : this.revolve.active ? this.revolve : undefined;
  }

  get active() {
    return this.sketch.active || !!this.solid;
  }

  view(bodies: readonly ViewBody[]) {
    return this.solid?.viewBodies(bodies) ?? bodies;
  }

  reset() {
    this.sketch.reset();
    this.extrude.reset();
    this.revolve.reset();
  }

  toolRow() {
    const active = this.sketch.active ? this.sketch : this.solid;
    return active ? [active.tool()] : [this.sketch.tool(), this.extrude.tool(), this.revolve.tool()];
  }

  status() {
    return this.sketch.active ? this.sketch.status() : this.solid?.status();
  }

  panel(view: ViewportView | undefined) {
    return this.solid?.render(view);
  }

  escape(event: KeyboardEvent) {
    return this.sketch.escape(event) || this.solid?.escape(event);
  }

  stepAction = (step: Step) => {
    if (this.sketch.canEdit(step)) return () => this.sketch.edit(step);
    if (this.extrude.canEdit(step)) return () => this.extrude.edit(step);
    if (this.revolve.canEdit(step)) return () => this.revolve.edit(step);
    return undefined;
  };

  formulaDestination(step: Step, field: string, back: () => void): SizeDestination {
    if (step.type === "extrude" && (field === "input.distance" || field === "input.oppositeDistance")) {
      const side = field === "input.distance" ? "text" : "opposite";
      const label = typeof step.input["oppositeDistance"] === "string" ? twoSideLabels[side] : "Depth";
      return destination(label, this.extrude.canEdit(step), () =>
        this.extrude.edit(step, back, `#${depthFieldId(side)}`),
      );
    }
    if (step.type === "revolve" && field === "input.angle")
      return destination("Angle", this.revolve.canEdit(step), () => this.revolve.edit(step));
    return this.#sketchDestination(step, field);
  }

  #sketchDestination(step: Step, field: string): SizeDestination {
    const sketch = sketchInputOf(step);
    if (sketch && sketch.shape !== "line" && sketch.shape !== "path") {
      const size = editableSizeField(sketch, field);
      if (size) return destination(size.label, this.sketch.canEdit(step), () => this.sketch.edit(step, size.selector));
    }
    // An exact saved path is more useful than a button that opens the wrong control.
    return { label: field };
  }
}

function destination(label: string, editable: boolean, open: () => void): SizeDestination {
  return editable ? { label, open } : { label };
}
