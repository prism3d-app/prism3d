import type { ViewportView } from "@prism3d/shared/viewport-view";
import { nothing } from "lit";
import type { OpenDesign } from "../../open/open-design";
import type { BodyTree } from "./bodies";
import type { FaceRepair } from "./face-repair";
import { messages } from "./messages";
import type { ModelTools } from "./model-tools";
import { panel } from "./panel";
import type { CadSizes } from "./sizes";
import type { StepActions } from "./step-actions";

interface Panels {
  readonly design: OpenDesign;
  readonly bodies: BodyTree;
  readonly repair: FaceRepair;
  readonly model: ModelTools;
  readonly sizes: CadSizes;
  readonly stepActions: StepActions;
  readonly changed: () => void;
  readonly editRevision: () => void;
  readonly view: ViewportView | undefined;
  readonly visible: boolean;
  readonly sizesVisible: boolean;
  readonly drafting: boolean;
  readonly canModel: boolean;
  readonly slow: boolean;
}

export function editorPanels(panels: Panels) {
  const { design, model, sizes, repair, editRevision, view, slow, sizesVisible, stepActions } = panels;
  const preview = stepActions.preview;
  const cards = preview.active
    ? preview.render()
    : sizes.editing
      ? nothing
      : (model.panel(view) ?? messages(design, slow, editRevision, repair, stepActions.deleted.render()));
  return [
    designTree(panels),
    cards,
    sizesVisible && !preview.active && !model.active && !repair.phase ? sizes.render(design) : nothing,
  ];
}

function designTree({
  design,
  bodies,
  repair,
  model,
  sizes,
  stepActions,
  drafting,
  canModel,
  changed,
  visible,
}: Panels) {
  if (!visible && !model.solid) return nothing;
  return panel(design, bodies, {
    repair,
    modeling: drafting,
    facePicking: model.extrude.faces.drawing,
    history: stepActions.preview,
    sizes: sizes.trigger(design, model.active || !canModel),
    edit: model.stepAction,
    actions: (step) => (drafting || !canModel ? nothing : stepActions.trigger(design, step)),
    changed,
  });
}
