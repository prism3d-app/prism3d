import { sameReference } from "../../design/references";
import type { Flat } from "../../engine/engine";
import { MAX_PROJECTIONS, type Projection } from "../../sketch/projection";
import { areaWith, distanceTo } from "./projection-pick";
import { linkedCurves, type ModelEdge, modelEdges, planeFrame } from "./projection-source";
import type { Drawing } from "./sketch-mode";

/** Model edges being projected into, or taken out of, the sketch that is open. */
export interface ProjectionDraft {
  readonly phase: "projection";
  readonly draft: Drawing;
  readonly links: readonly Projection[];
  /** Every model edge that this plane can show, as they were when the mode was opened. */
  readonly edges: readonly ModelEdge[];
  /** The edge the list has chosen, by its place among those still on offer. */
  readonly chosen: number;
  readonly area: Drawing["area"];
  readonly issue?: string | undefined;
}

/** A sketch on a face needs the built model to say where that face is. */
export const canProject = (draft: Drawing) => !draft.insertion && !draft.pending && !!planeFrame(draft);

export function startProjection(draft: Drawing): ProjectionDraft | undefined {
  if (!canProject(draft)) return undefined;
  const edges = modelEdges(draft);
  const links = draft.input.projections ?? [];
  const shown = [...edges.map(({ curve }) => curve), ...linkedCurves(draft).flatMap((curve) => curve ?? [])];
  return { phase: "projection", draft, links, edges, chosen: 0, area: areaWith(draft.area, shown) };
}

const linked = ({ links }: ProjectionDraft, { edge }: ModelEdge) =>
  links.some((link) => sameReference(link.edge, edge));

/** The model edges that are not projected yet. */
export const offered = (mode: ProjectionDraft) => mode.edges.filter((edge) => !linked(mode, edge));

/** What each projection is called, or nothing when the model in view does not have its edge. */
export function linkNames({ links, edges }: ProjectionDraft) {
  return links.map((link) => edges.find(({ edge }) => sameReference(edge, link.edge))?.label);
}

function nextId({ links }: ProjectionDraft) {
  const used = new Set(links.map(({ id }) => id));
  let number = 1;
  while (used.has(`projection_${number}`)) number++;
  return `projection_${number}`;
}

const full = "This sketch already has as many projected edges as it can keep.";

function project(mode: ProjectionDraft, picked: ModelEdge | undefined): ProjectionDraft {
  if (!picked) return mode;
  if (mode.links.length >= MAX_PROJECTIONS) return { ...mode, issue: full };
  return { ...mode, links: [...mode.links, { id: nextId(mode), edge: picked.edge }], chosen: 0, issue: undefined };
}

/** Project the edge that the list has chosen. */
export const projectChosen = (mode: ProjectionDraft) => project(mode, offered(mode)[mode.chosen]);

/** Project the offered edge nearest to a place on the sheet, when one is within reach. */
export function projectAt(mode: ProjectionDraft, point: Flat, reach: number): ProjectionDraft {
  const [nearest] = offered(mode)
    .map((edge) => ({ edge, away: distanceTo(edge.curve, point) }))
    .filter(({ away }) => away <= reach)
    .sort((a, b) => a.away - b.away);
  return project(mode, nearest?.edge);
}

export function removeProjection(mode: ProjectionDraft, id: string): ProjectionDraft {
  return { ...mode, links: mode.links.filter((link) => link.id !== id), chosen: 0, issue: undefined };
}

/** The open sketch with these projections. What was drawn is not changed. */
export function withProjections({ draft, links }: ProjectionDraft): Drawing {
  const { projections: _, ...rest } = draft.input;
  const input = links.length ? { ...rest, projections: links } : rest;
  return { ...draft, input, issue: undefined } as Drawing;
}
