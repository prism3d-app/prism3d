import { type EdgeReference, stepsNamedBy } from "../../design/references";
import type { Curve, FaceFrame, Topology } from "../../engine/engine";
import { find, referenceTo } from "../../engine/find";
import { frameOf, projectEdge } from "../../engine/project-edge";
import type { OpenDesign } from "../../open/open-design";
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

/** The bodies in view, only while they are the result of the design that is open. */
function builtModels({ shown, drawing }: OpenDesign) {
  return shown.view?.number === shown.state.number && !shown.isBuilding ? drawing.selection.models : [];
}

const topologiesOf = (open: OpenDesign) => builtModels(open).map(({ parts }) => parts?.topology ?? NONE);

/** A sketch can only project what the steps before it made. */
function madeBefore({ base, step }: Sketching) {
  const { steps } = base.design;
  const at = step ? steps.findIndex(({ id }) => id === step.id) : steps.length;
  const before = new Set(steps.slice(0, at).map(({ id }) => id));
  return (edge: EdgeReference) => stepsNamedBy(edge).every((id) => before.has(id));
}

/** Every edge of the model that can be projected onto this sketch's plane. */
export function modelEdges(draft: Sketching): readonly ModelEdge[] {
  const frame = planeFrame(draft);
  if (!frame) return [];
  const { open } = draft;
  const topologies = topologiesOf(open);
  const { fullName } = selectionNames(open.shown, open.drawing);
  const isBefore = madeBefore(draft);
  return builtModels(open).flatMap(({ id, parts }, body) =>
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
  if (!frame || !projections) return (projections ?? []).map(() => undefined);
  const models = builtModels(draft.open);
  const topologies = topologiesOf(draft.open);
  return projections.map(({ id, edge }: Projection) => {
    const found = find(topologies, edge);
    const exact = found.ok ? models[found.part.body]?.parts?.lines.curves[found.part.index] : undefined;
    return exact && projectEdge(id, exact, frame);
  });
}

/** The projected edges to draw with a sketch as guides. */
export const projectedOf = (draft: Sketching) =>
  linkedCurves(draft).flatMap((curve) => (curve ? [{ curve, state: "linked" as const }] : []));
