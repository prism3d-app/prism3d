import type { ArcCurve, BezierCurve, Curve, Flat } from "../engine/engine";
import { cross, difference, dot, length } from "../engine/flat";
import { SAME } from "../engine/outline";
import { chainContact, type LineCurve } from "../engine/profile";

/** A whole straight line in the sketch plane: the mirror. */
export interface MirrorLine {
  readonly point: Flat;
  readonly along: Flat;
}
export type ChainCurve = LineCurve | ArcCurve | BezierCurve;

/** A place as far behind the mirror as it is in front of it. */
export function mirrorPoint({ point, along }: MirrorLine, place: Flat): Flat {
  const from = difference(place, point);
  const far = (2 * dot(from, along)) / dot(along, along);
  return [point[0] + far * along[0] - from[0], point[1] + far * along[1] - from[1]];
}

/** Whether a place is on the mirror, where it is its own image. */
export const onMirror = ({ point, along }: MirrorLine, place: Flat) =>
  Math.abs(cross(difference(place, point), along)) <= SAME * length(along);

const onCircle = ([x, y]: Flat, radius: number, angle: number): Flat => [
  x + radius * Math.cos(angle),
  y + radius * Math.sin(angle),
];

/** An arc's image turns the other way round a centre that is the image of its own. */
function mirrorArc(mirror: MirrorLine, arc: ArcCurve, item: string): ArcCurve {
  const centre = mirrorPoint(mirror, arc.centre);
  const start = 2 * Math.atan2(mirror.along[1], mirror.along[0]) - arc.start;
  const sweep = -arc.sweep;
  // The ends are put on the new circle, so that they are exactly where its angles say.
  const ends = { from: onCircle(centre, arc.radius, start), to: onCircle(centre, arc.radius, start + sweep) };
  return { ...arc, ...ends, item, centre, start, sweep };
}

/** The image of one curve, under a name of its own. */
export function mirrorCurve<C extends Curve>(mirror: MirrorLine, curve: C, item?: string): C;
export function mirrorCurve(mirror: MirrorLine, curve: Curve, item = curve.item): Curve {
  const image = (place: Flat) => mirrorPoint(mirror, place);
  if (curve.kind === "circle") return { ...curve, item, centre: image(curve.centre) };
  if (curve.kind === "arc") return mirrorArc(mirror, curve, item);
  const ends = { item, from: image(curve.from), to: image(curve.to) };
  if (curve.kind === "line") return { ...curve, ...ends };
  const [first, second] = curve.handles;
  return { ...curve, ...ends, handles: [image(first), image(second)] };
}

/** The same curve drawn from its other end. */
function reversed(curve: ChainCurve): ChainCurve {
  const ends = { from: curve.to, to: curve.from };
  if (curve.kind === "line") return { ...curve, ...ends };
  if (curve.kind === "arc") return { ...curve, ...ends, start: curve.start + curve.sweep, sweep: -curve.sweep };
  return { ...curve, ...ends, handles: [curve.handles[1], curve.handles[0]] };
}

const itemName = /^[a-z0-9_]{1,32}$/;

/**
 * A name for the image of each item, the same every time: the item's own name after `mirror_` when that is a
 * usable name nothing else has, and the next free numbered one otherwise.
 */
export function mirrorNames(items: readonly string[], taken: Iterable<string> = items): string[] {
  const used = new Set(taken);
  let number = 0;
  const numbered = () => {
    do number++;
    while (used.has(`mirror_${number}`));
    return `mirror_${number}`;
  };
  return items.map((item) => {
    const own = `mirror_${item}`;
    const name = itemName.test(own) && !used.has(own) ? own : numbered();
    used.add(name);
    return name;
  });
}

export type Joined =
  | {
      readonly ok: true;
      /** The whole chain: what was drawn, and its image carried on from the end that is on the mirror. */
      readonly curves: readonly ChainCurve[];
      /** Only the image, in the order it is drawn. */
      readonly added: readonly ChainCurve[];
      /** Whether the image comes before what was drawn, because only the chain's start is on the mirror. */
      readonly before: boolean;
      /** Both ends are on the mirror, so the chain and its image make a closed outline. */
      readonly closed: boolean;
    }
  | { readonly ok: false; readonly issue: "apart" | "crossing" };

/**
 * An open chain carried on by its own mirror image. The chain has to have an end on the mirror for the two to
 * meet, and they may meet nowhere else. `names` are the image's items, in the order of the chain's own curves.
 */
export function joinMirror(curves: readonly ChainCurve[], mirror: MirrorLine, names: readonly string[]): Joined {
  const [first, last] = [curves[0], curves.at(-1)];
  const atStart = !!first && onMirror(mirror, first.from);
  const atEnd = !!last && onMirror(mirror, last.to);
  if (!atStart && !atEnd) return { ok: false, issue: "apart" };
  // Drawn backwards, the image runs from the chain's end to its start.
  const added = curves.map((curve, at) => reversed(mirrorCurve(mirror, curve, names[at]))).reverse();
  const all = atEnd ? [...curves, ...added] : [...added, ...curves];
  const closed = atStart && atEnd;
  if (chainContact(all, !closed)) return { ok: false, issue: "crossing" };
  return { ok: true, curves: all, added, before: !atEnd, closed };
}
