import type { InputOf } from "../build/build-step";
import { StepFailure } from "../build/failure";
import type { Plane, Profile } from "../engine/engine";
import { usableLine } from "../engine/profile";
import { constructionCurves } from "./construction";
import { type LinkPick, linkMotion } from "./link-motion";
import type { CheckedLink, LinkProfile } from "./links";
import { currentProfile } from "./path-steps";
import { roundProfile } from "./round";
import type { linkedFields } from "./sketch-steps";
import { solveLines } from "./solve-lines";

export type LinkedInput = InputOf<typeof linkedFields>;
type Lookup = (step: string) => LinkProfile | undefined;

function impossible(links: readonly CheckedLink[]): never {
  throw new StepFailure({ reason: "impossible", items: [...new Set(links.map(({ item }) => item))] });
}

function earlier(lookup: Lookup, step: string) {
  try {
    return lookup(step);
  } catch (error) {
    // site.sketch takes a whole-step reference. The saved leaf is the more precise item reference.
    if (error instanceof StepFailure && error.failure.reason === "missing") return undefined;
    throw error;
  }
}

function targetCurve(lookup: Lookup, { step, item }: CheckedLink["target"], at: number) {
  const field = `input.links.${at}.target`;
  const profile = earlier(lookup, step);
  if (!profile || (profile.authored && !profile.authored.has(item)))
    throw new StepFailure({ reason: "missing", field });
  const [target, another] = profile.curves.filter((curve) => curve.item === item);
  if (!target) throw new StepFailure({ reason: "missing", field });
  if (another) throw new StepFailure({ reason: "ambiguous", field });
  return { profile, target };
}

function lookupTarget(lookup: Lookup, link: CheckedLink, at: number, plane: Plane) {
  const { profile, target } = targetCurve(lookup, link.target, at);
  if (profile.frame || profile.offset !== 0 || profile.plane !== plane) impossible([link]);
  if (target.kind === "bezier" || (target.kind === "line" && !usableLine(target.from, target.to))) impossible([link]);
  return target;
}

function equalRadii(picks: readonly LinkPick[]) {
  const radii = new Map<string, number>();
  for (const { link, target } of picks) {
    if (link.kind !== "equalRadius") continue;
    if (target.kind === "line") impossible([link]);
    // As with position, choose one candidate, then check every requirement on the result.
    if (!radii.has(link.item)) radii.set(link.item, target.radius);
  }
  return radii;
}

function sized(input: LinkedInput, picks: readonly LinkPick[]) {
  const radii = equalRadii(picks);
  if (input.shape === "circle") return sizedCircle(input, radii.get("rim"));
  const resized = input.segments?.map((segment) => {
    if (segment.kind !== "arc" || segment.radius === undefined) return segment;
    if (segment.radius <= 0) impossible(input.links ?? []);
    return { ...segment, radius: radii.get(segment.id) ?? segment.radius };
  });
  const segments = resized && solveLines(resized, input.relations);
  if (resized && !segments) impossible(input.links ?? []);
  return { ...input, segments };
}

function sizedCircle(input: LinkedInput, radius: number | undefined) {
  if (input.diameter === undefined || input.diameter <= 0) impossible(input.links ?? []);
  return radius === undefined ? input : { ...input, diameter: 2 * radius };
}

function profile(input: LinkedInput): Profile {
  const { shape, rounds } = input;
  if (shape === "slot" || shape === "polygon") impossible(input.links ?? []);
  const sketch = roundProfile(currentProfile({ ...input, shape }), rounds);
  if (!sketch) impossible(input.links ?? []);
  return sketch;
}

/** The worker and the unfinished sketch both solve against actual, trimmed profile curves. */
export function solveLinks(input: LinkedInput, lookup: Lookup) {
  const { links = [], plane } = input;
  const construction = constructionCurves(input.construction);
  if (!construction) impossible(links);
  const picks = links.map((link, at) => ({
    link,
    target: lookupTarget(lookup, link, at, plane),
    axis: construction.find(({ item }) => item === link.axis),
  }));
  const seed = sized(input, picks);
  const delta = linkMotion(profile(seed).curves, picks, false);
  if (!delta) impossible(links);
  const x = seed.x + delta[0];
  const y = seed.y + delta[1];
  const sketch = profile({ ...seed, x, y });
  if (!linkMotion(sketch.curves, picks, true)) impossible(links);
  return { x, y, sketch, construction };
}
