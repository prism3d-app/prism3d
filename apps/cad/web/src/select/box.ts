import type { Sight } from "@prism3d/shared/viewport";
import { hasSurface, inBox, inRect, type Piece, type Rect, SCREEN_SLACK } from "./box-shapes";
import { BoxSurfaces, ProjectedMesh, pointAt, project, type TriangleRange } from "./box-surface";
import { type Model, type PartKind, type Parts, type Picked, wholeBody } from "./parts";

interface BoxPoint {
  readonly x: number;
  readonly y: number;
}

interface Window {
  readonly box: Rect;
  readonly contains: boolean;
  readonly surfaces: BoxSurfaces;
}

type Candidate = TriangleRange &
  (
    | { readonly kind: "filled"; readonly mesh: ProjectedMesh }
    | { readonly kind: "wire"; readonly segment: (at: number) => Piece }
  );

/** A containment drag includes the entire part, even portions hidden by another surface. */
function encloses(candidate: Candidate, box: Rect) {
  for (let at = candidate.first; at < candidate.end; at += 1) {
    const piece = candidate.kind === "filled" ? candidate.mesh.triangle(at) : candidate.segment(at);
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

function matches(candidate: Candidate, { box, contains, surfaces }: Window, owner: number) {
  if (surfaces.exhausted || (contains && !encloses(candidate, box))) return false;
  const skip = candidate.kind === "filled" ? candidate : undefined;
  for (const piece of clippedPieces(candidate, { box, contains, surfaces })) {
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
      const points = project(parts.lines.points, sight);
      const segment = (at: number) => [pointAt(points, at * 6), pointAt(points, at * 6 + 3)];
      return parts.lines.edges.flatMap(({ first, count }, index) =>
        matches({ kind: "wire", first, end: first + count, segment }, window, owner) ? { body, kind, index } : [],
      );
    }
    case "corner":
      return parts.topology.corners.flatMap(({ centre }, index) =>
        window.surfaces.sees(inBox([sight.place(centre)], window.box), owner) ? { body, kind, index } : [],
      );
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
  const meshes = visible.map(({ mesh }) => new ProjectedMesh(mesh, sight));
  const window = { box, contains: from.x <= to.x, surfaces: new BoxSurfaces(meshes) };
  return visible.flatMap(({ id, parts }, at) => {
    const mesh = meshes[at];
    return mesh && parts && !window.surfaces.exhausted ? picksOf(id, parts, mesh, sight, at, window, kind) : [];
  });
}
