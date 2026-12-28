import type { Sight, Vector, ViewportPoint } from "@prism3d/shared/viewport";
import { clipPiece, DEPTH_SLACK, pointAt, type Side, sectionSide } from "./geometry";
import { type Model, type PartKind, type Parts, type Picked, type PickView, wholeBody } from "./parts";
import { facesAt, frontAt } from "./surface";

/** How close to an edge or a corner counts as pointing at it, in CSS pixels. A pen or finger covers more. */
const REACH = { mouse: 5, pen: 8, touch: 14 };
/** A corner lies on edges, so it needs a little more room than they do. */
const CORNER = 1.5;
/** Of the edges within reach, only the nearest are worth a closer look. */
const TRIED = 12;

/** An edge or corner within reach, before it is known whether something hides it. */
interface Near {
  readonly part: Picked;
  readonly away: number;
  /** Where on it is nearest to the pointer: CSS pixels, then millimetres toward the viewer. */
  readonly at: readonly [x: number, y: number, depth: number];
}

type Place = readonly [number, number];
type Lines = Parts["lines"];
type Drawn = Model & { readonly parts: Parts };

/** The nearest place on a line from a to b, both as seen on the canvas. */
function nearestOn(a: Near["at"], b: Near["at"], [x, y]: Place): Near["at"] {
  const [across, down] = [b[0] - a[0], b[1] - a[1]];
  const length = across * across + down * down;
  const along = length ? Math.max(0, Math.min(1, ((x - a[0]) * across + (y - a[1]) * down) / length)) : 0;
  return [a[0] + across * along, a[1] + down * along, a[2] + (b[2] - a[2]) * along];
}

const awayFrom = ([x, y]: Place, at: Near["at"]) => Math.hypot(at[0] - x, at[1] - y);

/** A ball around an edge. */
interface Ball {
  readonly centre: Vector;
  readonly radius: number;
}

function ballAround({ points }: Lines, first: number, count: number): Ball {
  const centre = pointAt(points, first * 6 + Math.floor(count / 2) * 6);
  let radius = 0;
  for (let index = first * 6; index < (first + count) * 6; index += 3) {
    const [x, y, z] = pointAt(points, index);
    radius = Math.max(radius, Math.hypot(x - centre[0], y - centre[1], z - centre[2]));
  }
  return { centre, radius };
}

const known = new WeakMap<Lines, readonly Ball[]>();

/** Most edges are nowhere near the pointer, and their balls say so at once. */
function ballsOf(lines: Lines) {
  const balls = known.get(lines) ?? lines.edges.map(({ first, count }) => ballAround(lines, first, count));
  known.set(lines, balls);
  return balls;
}

function edgeAt({ points, edges }: Lines, index: number, sight: Sight, place: Place, section?: Side) {
  const { first = 0, count = 0 } = edges[index] ?? {};
  let nearest: Pick<Near, "away" | "at"> | undefined;
  for (let line = first; line < first + count; line += 1) {
    const segment = [pointAt(points, line * 6), pointAt(points, line * 6 + 3)];
    const [a, b = a] = section ? clipPiece(segment, section) : segment;
    if (!a || !b) continue;
    const at = nearestOn(sight.place(a), sight.place(b), place);
    const away = awayFrom(place, at);
    if (away < (nearest?.away ?? Infinity)) nearest = { away, at };
  }
  return nearest;
}

function edgesNear({ id, parts }: Drawn, sight: Sight, place: Place, reach: number, section?: Side): Near[] {
  return ballsOf(parts.lines).flatMap(({ centre, radius }, index) => {
    if (awayFrom(place, sight.place(centre)) > radius * sight.scale + reach) return [];
    const near = edgeAt(parts.lines, index, sight, place, section);
    return near && near.away <= reach ? { part: { body: id, kind: "edge", index }, ...near } : [];
  });
}

function cornersNear({ id, parts }: Drawn, sight: Sight, place: Place, reach: number, section?: Side): Near[] {
  return parts.topology.corners.flatMap(({ centre }, index) => {
    if (section && section(centre) < 0) return [];
    const at = sight.place(centre);
    const away = awayFrom(place, at);
    return away <= reach ? { part: { body: id, kind: "corner", index }, away, at } : [];
  });
}

/** The front kept CAD face at a place. */
function frontOf(bodies: readonly Drawn[], sight: Sight, x: number, y: number, section?: Side) {
  let front: { readonly part: Picked; readonly depth: number } | undefined;
  for (const { id, mesh, parts } of bodies) {
    const hit = frontAt(mesh, parts.faces, sight, x, y, section);
    if (hit && hit.depth > (front?.depth ?? -Infinity))
      front = { part: { body: id, kind: "face", index: hit.face }, depth: hit.depth };
  }
  return front;
}

function capDepth(caps: PickView["caps"], sight: Sight, x: number, y: number) {
  let front = -Infinity;
  // Caps already describe the cut surface; don't clip their rounded mesh vertices again.
  for (const cap of caps ?? []) front = Math.max(front, frontAt(cap, undefined, sight, x, y)?.depth ?? -Infinity);
  return front;
}

const isDrawn = (model: Model): model is Drawn => model.parts !== undefined && !model.isHidden;

function pickKind(
  bodies: readonly Drawn[],
  sight: Sight,
  { x, y, pointer }: ViewportPoint,
  kind: PartKind,
  section: Side | undefined,
  caps: PickView["caps"],
) {
  if (kind === "face" || kind === "body") {
    const front = frontOf(bodies, sight, x, y, section);
    if (!front || front.depth <= capDepth(caps, sight, x, y) + DEPTH_SLACK) return undefined;
    return kind === "body" ? wholeBody(front.part.body) : front.part;
  }
  const reach = REACH[pointer];
  // An edge can lie up to a pixel from its tessellated face. The unrelated cap gets no such allowance.
  const isSeen = ({ at }: Near) =>
    at[2] > capDepth(caps, sight, at[0], at[1]) + DEPTH_SLACK &&
    at[2] >= (frontOf(bodies, sight, at[0], at[1], section)?.depth ?? -Infinity) - 1 / sight.scale;
  const near = bodies.flatMap((body) =>
    kind === "corner"
      ? cornersNear(body, sight, [x, y], reach * CORNER, section)
      : edgesNear(body, sight, [x, y], reach, section),
  );
  return near
    .sort((a, b) => a.away - b.away)
    .slice(0, TRIED)
    .find(isSeen)?.part;
}

const pickOrder: readonly PartKind[] = ["corner", "edge", "face"];

/** The corner, edge or face that a person sees at the pointer. Edges and corners win over the faces around them. */
export function pickAt(
  models: readonly Model[],
  sight: Sight,
  at: ViewportPoint,
  kind?: PartKind,
  appearance?: PickView,
): Picked | undefined {
  const bodies = models.filter(isDrawn);
  const section = sectionSide(appearance?.clip);
  for (const wanted of kind ? [kind] : pickOrder) {
    const part = pickKind(bodies, sight, at, wanted, section, appearance?.caps);
    if (part) return part;
  }
  return undefined;
}

/** Look past the front surface only when the person explicitly asks what's under the pointer. */
export function partsAt(
  models: readonly Model[],
  sight: Sight,
  { x, y, pointer }: ViewportPoint,
  appearance?: PickView,
): Picked[] {
  const reach = REACH[pointer];
  const section = sectionSide(appearance?.clip);
  return models
    .filter(isDrawn)
    .flatMap((body) => {
      const { id, mesh, parts } = body;
      const faces = facesAt(mesh, parts.faces, sight, x, y, section).map(
        ({ face, depth }): Near => ({ part: { body: id, kind: "face", index: face }, away: 0, at: [x, y, depth] }),
      );
      return [
        ...faces,
        ...edgesNear(body, sight, [x, y], reach, section),
        ...cornersNear(body, sight, [x, y], reach * CORNER, section),
      ];
    })
    .sort((a, b) => b.at[2] - a.at[2] || a.away - b.away)
    .map(({ part }) => part);
}
