import { evaluate, type Values } from "../design/formula/evaluate";
import { usableArc } from "../engine/arc";
import type { ArcCurve, BezierCurve, Flat, Profile } from "../engine/engine";
import { cross, difference, dot, length, offset, unit } from "../engine/flat";
import { SAME } from "../engine/outline";
import { type LineCurve, profileIssue, usableLine } from "../engine/profile";
import { contactBetween } from "../engine/profile-contacts";

export type CornerRound<T> = { readonly after: string; readonly id: string; readonly radius: T };
export const ROUND_SKETCH_VERSION = 7;

export function readRounds(rounds: readonly CornerRound<string>[] = [], values: Values) {
  const resolved: CornerRound<number>[] = [];
  for (const round of rounds) {
    const radius = evaluate(round.radius, "length", values);
    if (!radius.ok) return undefined;
    resolved.push({ ...round, radius: radius.value });
  }
  return resolved;
}

type ChainCurve = LineCurve | ArcCurve | BezierCurve;
type Corner = {
  readonly incoming: LineCurve;
  readonly outgoing: LineCurve;
  readonly into: Flat;
  readonly away: Flat;
  readonly sine: number;
  readonly cosine: number;
};

const PARALLEL_ROUNDOFF = 8 * Number.EPSILON;

function direction({ from, to }: LineCurve) {
  const delta = difference(to, from);
  return unit(delta, length(delta));
}

function cornerBetween(incoming: ChainCurve, outgoing: ChainCurve): Corner | undefined {
  if (incoming.kind !== "line" || outgoing.kind !== "line") return undefined;
  if (length(difference(incoming.to, outgoing.from)) >= SAME) return undefined;
  if (!usableLine(incoming.from, incoming.to) || !usableLine(outgoing.from, outgoing.to)) return undefined;
  const into = direction(incoming);
  const away = direction(outgoing);
  const sine = cross(into, away);
  if (Math.abs(sine) <= PARALLEL_ROUNDOFF) return undefined;
  return { incoming, outgoing, into, away, sine, cosine: dot(into, away) };
}

function* corners(curves: readonly ChainCurve[], open: boolean) {
  for (const [index, incoming] of curves.entries()) {
    const outgoing = curves[index + 1] ?? (open ? undefined : curves[0]);
    const corner = outgoing && cornerBetween(incoming, outgoing);
    if (corner) yield corner;
  }
}

export function roundableCorners(curves: readonly ChainCurve[], open: boolean): { after: string; point: Flat }[] {
  return Array.from(corners(curves, open), ({ incoming }) => ({ after: incoming.item, point: incoming.to }));
}

function tangentArc({ incoming, outgoing, into, away, sine, cosine }: Corner, item: string, radius: number) {
  if (!Number.isFinite(radius) || radius <= 0) return undefined;
  // Equivalent forms of tan(turn / 2); use the one that does not subtract nearly equal values.
  const tangent = radius * (cosine < 0 ? (1 - cosine) / Math.abs(sine) : Math.abs(sine) / (1 + cosine));
  // At a seam closed within tolerance the endpoints can differ. Intersect the original
  // supports so both trims are still on the lines they replace.
  const gap = difference(outgoing.from, incoming.to);
  const before = tangent - cross(gap, away) / sine;
  const after = tangent + cross(gap, into) / sine;
  if (!(before > 0 && after > 0)) return undefined;
  const from = offset(incoming.to, into, -before);
  const to = offset(outgoing.from, away, after);
  const normal: Flat = [-into[1], into[0]];
  const centre = offset(from, normal, Math.sign(sine) * radius);
  const arc: ArcCurve = {
    kind: "arc",
    item,
    from,
    to,
    centre,
    radius,
    start: Math.atan2(-normal[1] * Math.sign(sine), -normal[0] * Math.sign(sine)),
    sweep: Math.atan2(sine, cosine),
  };
  return usableArc(arc) ? arc : undefined;
}

function trim(line: LineCurve, start: ArcCurve | undefined, end: ArcCurve | undefined) {
  if (!start && !end) return line;
  const from = start?.to ?? line.from;
  const to = end?.from ?? line.to;
  // Trims from opposite ends of one line may meet or pass one another.
  return dot(difference(to, from), direction(line)) > SAME ? { ...line, from, to } : undefined;
}

export function roundProfile(profile: Profile, rounds: readonly CornerRound<number>[] | undefined) {
  if (!rounds?.length) return profile;
  if (!profile.curves.every((curve) => curve.kind !== "circle")) return undefined;
  const curves = roundedCurves(profile.curves, profile.open === true, rounds);
  return curves && { ...profile, curves };
}

/** Apply independent trims to the original chain, never to the result of another round. */
export function roundedCurves<C extends ChainCurve>(
  curves: readonly C[],
  open: boolean,
  rounds: readonly CornerRound<number>[] | undefined,
): readonly (C | ArcCurve)[] | undefined {
  if (!rounds?.length) return curves;
  const plan = planRounds(curves, open, rounds);
  if (!plan) return undefined;
  const result = trimmedChain(curves, plan.starts, plan.ends);
  if (!result) return undefined;
  const invalid = open ? openRoundContact(result, new Set(plan.ends.values())) : profileIssue({ curves: result });
  return invalid ? undefined : result;
}

function planRounds(curves: readonly ChainCurve[], open: boolean, rounds: readonly CornerRound<number>[]) {
  const choices = new Map(Array.from(corners(curves, open), (corner) => [corner.incoming.item, corner]));
  const ids = new Set(curves.map(({ item }) => item));
  const ends = new Map<string, ArcCurve>();
  const starts = new Map<string, ArcCurve>();
  for (const { after, id, radius } of rounds) {
    const corner = choices.get(after);
    if (!corner || ends.has(after) || ids.has(id)) return undefined;
    const arc = tangentArc(corner, id, radius);
    if (!arc) return undefined;
    ends.set(after, arc);
    starts.set(corner.outgoing.item, arc);
    ids.add(id);
  }
  return { starts, ends };
}

function trimmedChain<C extends ChainCurve>(
  curves: readonly C[],
  starts: ReadonlyMap<string, ArcCurve>,
  ends: ReadonlyMap<string, ArcCurve>,
) {
  const result: (C | ArcCurve)[] = [];
  for (const curve of curves) {
    const end = ends.get(curve.item);
    // A trimmed line is still a line with the same ID.
    const trimmed = curve.kind === "line" ? (trim(curve, starts.get(curve.item), end) as C | undefined) : curve;
    if (!trimmed) return undefined;
    result.push(trimmed);
    if (end) result.push(end);
  }
  return result;
}

function openRoundContact(curves: readonly ChainCurve[], rounds: ReadonlySet<ArcCurve>) {
  // Open chains may already cross. Only test contacts involving a newly inserted arc.
  return curves.some(
    (curve, at) =>
      curve.kind === "arc" &&
      rounds.has(curve) &&
      curves.some((other, index) => index !== at && contactBetween(curve, other, roundJoins(curve, index - at))),
  );
}

function roundJoins(arc: ArcCurve, relativeIndex: number): readonly Flat[] {
  if (relativeIndex === -1) return [arc.from];
  return relativeIndex === 1 ? [arc.to] : [];
}
