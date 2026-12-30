import type { Flat } from "../../engine/engine";
import { type DimensionTarget, nearestDimension, resizeDimension } from "./dimension-draft";
import type { Drawing } from "./sketch-mode";

type Stage =
  { readonly kind: "select" } | { readonly kind: "edit" | "link"; readonly value: string; readonly invalid: boolean };

export interface DimensionDraft {
  readonly phase: "dimension";
  readonly draft: Drawing;
  readonly targets: readonly DimensionTarget[];
  readonly selected: DimensionTarget;
  readonly stage: Stage;
}

export const dimensionStart = ".cad-editor-dimension-geometry";
const valueFocus = ".cad-editor-dimension-value";
const toolFocus = ".cad-editor-dimension-tool";

export function dimensionActions(
  current: () => DimensionDraft | undefined,
  show: (mode: DimensionDraft | Drawing, focus?: string) => void,
) {
  function choose(target?: DimensionTarget) {
    const mode = current();
    if (mode?.stage.kind === "select" && target) show({ ...mode, selected: target });
  }
  function edit(value: string, focus?: string) {
    const mode = current();
    if (mode) show({ ...mode, stage: { kind: "edit", value, invalid: false } }, focus);
  }
  return {
    choose,
    click(point: Flat, pixelsPerMm: number) {
      const mode = current();
      if (mode?.stage.kind === "select") choose(nearestDimension(mode.targets, point, pixelsPerMm));
    },
    input: (value: string) => edit(value),
    link() {
      const mode = current();
      if (mode?.stage.kind === "edit")
        show(
          { ...mode, stage: { ...mode.stage, kind: "link" } },
          ".cad-editor-dimension-link:not(:disabled), .cad-editor-dimension-back",
        );
    },
    use: (name: string) => edit(name, valueFocus),
    submit(event: SubmitEvent) {
      event.preventDefault();
      const mode = current();
      if (!mode) return;
      const { stage, selected, draft } = mode;
      if (stage.kind === "select") return edit(selected.source, valueFocus);
      if (stage.kind !== "edit") return;
      const next = resizeDimension(draft, selected, stage.value);
      if (next) show(next, toolFocus);
      else show({ ...mode, stage: { ...stage, invalid: true } }, valueFocus);
    },
    cancel() {
      const mode = current();
      if (!mode) return;
      const { stage } = mode;
      if (stage.kind === "link") show({ ...mode, stage: { ...stage, kind: "edit" } }, valueFocus);
      else if (stage.kind === "edit") show({ ...mode, stage: { kind: "select" } }, dimensionStart);
      else show(mode.draft, toolFocus);
    },
  };
}

export type DimensionActions = ReturnType<typeof dimensionActions>;
