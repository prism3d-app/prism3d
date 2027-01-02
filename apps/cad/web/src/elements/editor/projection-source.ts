import { type EdgeReference, stepsNamedBy } from "../../design/references";
import type { Curve, FaceFrame, Topology } from "../../engine/engine";
import { find, referenceTo } from "../../engine/find";
import { frameOf, projectEdge } from "../../engine/project-edge";
import type { DrawStore } from "../../open/drawing";
import { placedFrame, readPlacement } from "../../sketch/placement";
import type { Projection } from "../../sketch/projection";
import type { SketchInput } from "../../sketch/sketch";
import { selectionNames } from "./selected";
import { sketchFrame } from "./sketch-face";
import type { SketchDraft } from "./sketch-workspace";

type Sketching = SketchDraft & { readonly input: SketchInput };

/** A model edge that has an exact curve on the sketch plane, and a name to find it by after a rebuild. */
export interface ModelEdge {
  readonly label: string;
  readonly edge: EdgeReference;
  readonly curve: Curve;
}

const NONE: Topology = { faces: [], edges: [], corners: [] };

/** Where the sketch plane is in space. A face's place is only known from the model that was built. */
export function planeFrame({ input, outline, step, open, base }: Sketching): FaceFrame | undefined {
  if (input.face) return outline?.frame ?? (step && sketchFrame(open, step.id));
  if (!input.placement) return frameOf(input);
  const placement = readPlacement(input.placement, base.design);
  return placement && placedFrame(input.plane, placement);
}

/** An inserted sketch never borrows a later drawing, even if it has the same body IDs. */
function projectionDrawing({ open: { shown, drawing }, insertion }: Sketching) {
  const number = insertion?.seen ?? shown.state.number;
  if (shown.state.number !== number || shown.view?.number !== number || shown.isBuilding) return undefined;
  return insertion?.drawing ?? drawing;
}

const topologiesOf = (drawing: DrawStore) => drawing.selection.models.map(({ parts }) => parts?.topology ?? NONE);

/** A sketch can only project what the steps before it made. */
function madeBefore({ base, step, insertion }: Sketching) {
  const { steps } = base.design;
  const anchor = insertion?.before ?? step?.id;
  const at = anchor ? steps.findIndex(({ id }) => id === anchor) : steps.length;
  const before = new Set(steps.slice(0, Math.max(0, at)).map(({ id }) => id));
  return (edge: EdgeReference) => stepsNamedBy(edge).every((id) => before.has(id));
}

/** Every edge of the model that can be projected onto this sketch's plane. */
export function modelEdges(draft: Sketching): readonly ModelEdge[] {
  const frame = planeFrame(draft);
  const drawing = projectionDrawing(draft);
  if (!frame || !drawing) return [];
  const { open } = draft;
  const topologies = topologiesOf(drawing);
  const { fullName } = selectionNames(open.shown, drawing);
  const isBefore = madeBefore(draft);
  return drawing.selection.models.flatMap(({ id, parts }, body) =>
    (parts?.lines.curves ?? []).flatMap((exact, index) => {
      const curve = exact && projectEdge("", exact, frame);
      const edge = curve && referenceTo(topologies, "edge", { body, index });
      if (!curve || edge?.kind !== "edge" || !isBefore(edge)) return [];
      return [{ label: fullName({ body: id, kind: "edge", index }), edge, curve }];
    }),
  );
}

/**
 * Each projection's curve on the model in view, or nothing for one that is not there. The build draws them from
 * the model as it was at the sketch; this is only how the editor shows them.
 */
export function linkedCurves(draft: Sketching, projections = draft.input.projections): readonly (Curve | undefined)[] {
  const frame = projections?.length ? planeFrame(draft) : undefined;
  const drawing = projectionDrawing(draft);
  if (!frame || !projections || !drawing) return (projections ?? []).map(() => undefined);
  const { models } = drawing.selection;
  const topologies = topologiesOf(drawing);
  return projections.map(({ id, edge }: Projection) => {
    const found = find(topologies, edge);
    const exact = found.ok ? models[found.part.body]?.parts?.lines.curves[found.part.index] : undefined;
    return exact && projectEdge(id, exact, frame);
  });
}

/** The projected edges to draw with a sketch as guides. */
export const projectedOf = (draft: Sketching) =>
  linkedCurves(draft).flatMap((curve) => (curve ? [{ curve, state: "linked" as const }] : []));
