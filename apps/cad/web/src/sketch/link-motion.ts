import { reachesArc } from "../engine/arc";
import type { Curve, Flat } from "../engine/engine";
import { cross, difference, dot, finite, length, offset, unit } from "../engine/flat";
import { SAME } from "../engine/outline";
import type { LineCurve } from "../engine/profile";
import type { CheckedLink } from "./links";
import { mirrorPoint } from "./mirror";

type Round = Extract<Curve, { kind: "arc" | "circle" }>;
type LinkCurve = LineCurve | Round;
export interface LinkPick {
  readonly link: CheckedLink;
  readonly target: LinkCurve;
  readonly axis: LineCurve | undefined;
}

/** A line tangent constrains only the normal component. A round tangent uses the initial radial direction
 * unless a fixed point already gives both coordinates. */
type Motion =
  | { readonly kind: "normal"; readonly normal: Flat; readonly delta: Flat }
  | { readonly kind: "fixed" | "radial" | "size"; readonly delta: Flat };

function point(curve: LinkCurve, which: CheckedLink["point"]) {
  if (which === "center") return curve.kind === "line" ? undefined : curve.centre;
  if (curve.kind === "circle") return undefined;
  return which === "start" ? curve.from : curve.to;
}

function destination({ link, target, axis }: LinkPick) {
  if (link.kind === "midpoint")
    return target.kind === "line" ? offset(target.from, difference(target.to, target.from), 0.5) : undefined;
  const place = point(target, link.targetPoint);
  if (!place || !axis) return place;
  const along = difference(axis.to, axis.from);
  return mirrorPoint({ point: axis.from, along: unit(along, length(along)) }, place);
}

function reaches(round: Round, contact: Flat) {
  return round.kind === "circle" || reachesArc(round, contact);
}

function external(moving: Round, target: Round, check: boolean): Motion | undefined {
  const between = difference(moving.centre, target.centre);
  const span = length(between);
  if (!(span > SAME)) return undefined;
  const along = unit(between, span);
  const contact = offset(target.centre, along, target.radius);
  if (check && !(reaches(target, contact) && reaches(moving, contact))) return undefined;
  return { kind: "radial", delta: offset([0, 0], along, target.radius + moving.radius - span) };
}

function contactOnBoth(line: LineCurve, round: Round, along: Flat, span: number, at: number) {
  if (at < -SAME || at > span + SAME) return false;
  return reaches(round, offset(line.from, along, at));
}

function againstLine(
  line: LineCurve,
  round: Round,
  shiftLine: boolean,
  side: CheckedLink["side"],
  check: boolean,
): Motion | undefined {
  if (!side) return undefined;
  const direction = difference(line.to, line.from);
  const span = length(direction);
  const along = unit(direction, span);
  const normal: Flat = [-along[1], along[0]];
  const relative = difference(round.centre, line.from);
  const at = dot(relative, along);
  if (check && !contactOnBoth(line, round, along, span, at)) return undefined;
  const desired = side === "left" ? round.radius : -round.radius;
  const amount = desired - dot(relative, normal);
  return { kind: "normal", normal, delta: offset([0, 0], normal, shiftLine ? -amount : amount) };
}

function tangent(moving: LinkCurve, { target, link }: LinkPick, check: boolean) {
  if (moving.kind === "line")
    return target.kind === "line" ? undefined : againstLine(moving, target, true, link.side, check);
  if (target.kind === "line") return againstLine(target, moving, false, link.side, check);
  return link.side ? undefined : external(moving, target, check);
}

function fixed(from: Flat | undefined, to: Flat | undefined): Motion | undefined {
  return from && to ? { kind: "fixed", delta: difference(to, from) } : undefined;
}

function matchedRadius(moving: LinkCurve, target: LinkCurve): Motion | undefined {
  if (moving.kind === "line" || target.kind === "line") return undefined;
  return Math.abs(target.radius - moving.radius) <= SAME ? { kind: "size", delta: [0, 0] } : undefined;
}

function motion(moving: LinkCurve, pick: LinkPick, check: boolean): Motion | undefined {
  const { target, link } = pick;
  switch (link.kind) {
    case "tangent":
      return tangent(moving, pick, check);
    case "concentric":
      return fixed(point(moving, "center"), point(target, "center"));
    case "touching":
    case "midpoint":
    case "symmetric":
      return fixed(point(moving, link.point), destination(pick));
    case "equalRadius":
      return matchedRadius(moving, target);
    default:
      return link.kind satisfies never;
  }
}

function translation(motions: readonly Motion[]): Flat {
  const fixed = motions.find(({ kind }) => kind === "fixed");
  if (fixed) return fixed.delta;
  const radial = motions.find(({ kind }) => kind === "radial");
  if (radial) return radial.delta;
  const normals = motions.filter((motion) => motion.kind === "normal");
  const first = normals[0];
  if (!first) return [0, 0];
  // A second independent line tangent fixes the remaining freedom along the first line.
  const along: Flat = [-first.normal[1], first.normal[0]];
  for (const { normal, delta } of normals) {
    if (Math.abs(cross(first.normal, normal)) <= 8 * Number.EPSILON) continue;
    const amount = dot(difference(delta, first.delta), normal) / dot(along, normal);
    return offset(first.delta, along, amount);
  }
  return first.delta;
}

function requiredMotion(curves: readonly Curve[], pick: LinkPick, check: boolean) {
  const moving = curves.find(({ item }) => item === pick.link.item);
  if (!moving || moving.kind === "bezier") return undefined;
  const required = motion(moving, pick, check);
  if (!required || !finite(required.delta)) return undefined;
  return check && length(required.delta) > SAME ? undefined : required;
}

/** Check the final, rebuilt geometry as well as the seed: no later link can move an earlier one off its mark. */
export function linkMotion(curves: readonly Curve[], picks: readonly LinkPick[], check: boolean) {
  const motions: Motion[] = [];
  for (const pick of picks) {
    const required = requiredMotion(curves, pick, check);
    if (!required) return undefined;
    motions.push(required);
  }
  return translation(motions);
}
