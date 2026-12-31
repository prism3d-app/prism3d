import type { BrowserRuntime } from "@prism3d/shared/runtime";
import type { EditorPlateId } from "../../open/editor-document";
import type { OpenModel } from "../../open/open-model";
import { PartControls } from "./part-controls";
import { PartCopyControls } from "./part-copy-controls";
import { PlacementControls } from "./placement-controls";
import type { RowMenu } from "./row-menu";

export function platePartControls(
  host: HTMLElement,
  runtime: BrowserRuntime,
  model: OpenModel,
  update: () => void,
  show: (plate: EditorPlateId) => void,
  menus: RowMenu,
) {
  return new PartControls(
    host,
    runtime,
    model,
    show,
    new PlacementControls(model.parts.placement, update),
    new PartCopyControls(update),
    menus,
    update,
  );
}
