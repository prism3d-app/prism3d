import type { Sight } from "@prism3d/shared/viewport";
import { hasSurface, inBox, inRect, type Rect, SCREEN_SLACK } from "./box-shapes";
import { BoxSurfaces, ProjectedMesh, type TriangleRange } from "./box-surface";
import { clipPiece, type Piece, pointAt, type Side, sectionSide } from "./geometry";
import { type Model, type PartKind, type Parts, type Picked, type PickView, wholeBody } from "./parts";

interface BoxPoint {
  readonly x: number;
  readonly y: number;
}

interface Window {
  readonly box: Rect;
  readonly contains: boolean;
  readonly surfaces: BoxSurfaces;
  readonly section: Side | undefined;
}

type Candidate = TriangleRange &
  (
    | { readonly kind: "filled"; readonly mesh: ProjectedMesh }
    | { readonly kind: "wire"; readonly segment: (at: number) => Piece }
  );

/** A containment drag includes the entire kept part, even portions hidden by another surface. */
function encloses(candidate: Candidate, box: Rect) {
  for (let at = candidate.first; at < candidate.end; at += 1) {
    const piece = candidate.kind === "filled" ? candidate.mesh.pieceAt(at) : candidate.segment(at);
    if (!piece.every((point) => inRect(point, box))) return false;
  }
  return true;
}

function* piecesIn(candidate: Candidate, box: Rect): Generator<Piece> {
  if (candidate.kind === "filled") {
    for (const triangle of candidate.mesh.inBox(candidate, box)) if (hasSurface(triangle)) yield triangle;
  } else {
    for (let at = candidate.first; at < candidate.end; at += 1) yield candidate.segment(at);
  }
}

function* clippedPieces(candidate: Candidate, { box, contains }: Window) {
  for (const piece of piecesIn(candidate, box)) yield contains ? piece : inBox(piece, box);
}

function matches(candidate: Candidate, window: Window, owner: number) {
  const { box, contains, surfaces } = window;
  if (surfaces.exhausted || (contains && !encloses(candidate, box))) return false;
  const skip = candidate.kind === "filled" ? candidate : undefined;
  for (const piece of clippedPieces(candidate, window)) {
    if (surfaces.sees(piece, owner, skip)) return true;
    if (surfaces.exhausted) return false;
  }
  return false;
}

function picksOf(
  body: string,
  parts: Parts,
  mesh: ProjectedMesh,
  sight: Sight,
  owner: number,
  window: Window,
  kind: PartKind,
): readonly Picked[] {
  switch (kind) {
    case "body":
      return matches({ kind: "filled", first: 0, end: mesh.size, mesh }, window, owner) ? [wholeBody(body)] : [];
    case "face":
      return parts.faces.flatMap(({ face: index, first, count }) =>
        matches({ kind: "filled", first, end: first + count, mesh }, window, owner) ? { body, kind, index } : [],
      );
    case "edge": {
      const { points } = parts.lines;
      const segment = (at: number) => {
        const ends = [pointAt(points, at * 6), pointAt(points, at * 6 + 3)];
        return (window.section ? clipPiece(ends, window.section) : ends).map(sight.place);
      };
      return parts.lines.edges.flatMap(({ first, count }, index) =>
        matches({ kind: "wire", first, end: first + count, segment }, window, owner) ? { body, kind, index } : [],
      );
    }
    case "corner":
      return parts.topology.corners.flatMap(({ centre }, index) => {
        if (window.section && window.section(centre) < 0) return [];
        return window.surfaces.sees(inBox([sight.place(centre)], window.box), owner) ? { body, kind, index } : [];
      });
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

/** Left to right encloses; right to left crosses. Neither selects through an opaque surface. */
export function pickBox(
  models: readonly Model[],
  sight: Sight,
  from: BoxPoint,
  to: BoxPoint,
  kind: PartKind = "face",
  appearance?: PickView,
): readonly Picked[] {
  if (![from.x, from.y, to.x, to.y].every(Number.isFinite)) return [];
  const box = {
    left: Math.min(from.x, to.x) - SCREEN_SLACK,
    top: Math.min(from.y, to.y) - SCREEN_SLACK,
    right: Math.max(from.x, to.x) + SCREEN_SLACK,
    bottom: Math.max(from.y, to.y) + SCREEN_SLACK,
  };
  const visible = models.filter(({ isHidden }) => !isHidden);
  if (!visible.some(({ parts }) => parts)) return [];
  const section = sectionSide(appearance?.clip);
  const meshes = visible.map(({ mesh }) => new ProjectedMesh(mesh, sight, section));
  // Caps cast shadows but are not candidates, and win depth ties against body geometry.
  const caps = (appearance?.caps ?? []).map((mesh) => new ProjectedMesh(mesh, sight));
  const window = { box, contains: from.x <= to.x, surfaces: new BoxSurfaces([...meshes, ...caps]), section };
  return visible.flatMap(({ id, parts }, at) => {
    const mesh = meshes[at];
    return mesh && parts && !window.surfaces.exhausted ? picksOf(id, parts, mesh, sight, at, window, kind) : [];
  });
}
