import type { Step } from "../../design/design";
import { linkKey, type SketchLink } from "../../sketch/links";
import { readSketch, type SketchInput, sketchInputOf } from "../../sketch/sketch";
import { dimensionGeometry } from "./dimension-draft";
import { compatible, type LinkKind, type LinkPick, linkPicks, tangentSide } from "./link-picks";
import { finished, outlineOf } from "./offset-draft";
import { areaWith } from "./projection-pick";
import type { Drawing } from "./sketch-mode";

export const linkNames = {
  tangent: "Tangent",
  concentric: "Concentric",
  touching: "Touching",
  midpoint: "Midpoint",
  symmetric: "Symmetric",
  equalRadius: "Equal radius",
} as const;

export interface LinkDraft {
  readonly phase: "links";
  readonly draft: Drawing;
  readonly moving: readonly LinkPick[];
  readonly fixed: readonly LinkPick[];
  readonly kinds: readonly LinkKind[];
  readonly pair: Pair | undefined;
  readonly issue?: string | undefined;
}

interface Pair {
  readonly kind: LinkKind;
  readonly moving: LinkPick;
  readonly fixed: LinkPick;
  readonly axis: string | undefined;
}

function basePlane(input: SketchInput) {
  return !input.face && !input.placement && input.plane;
}

function* earlier({ step, base, input, open }: Drawing) {
  for (const source of base.design.steps) {
    if (source.id === step?.id) break;
    if (!source.enabled || source.type !== "sketch" || open.shown.failures.has(source.id)) continue;
    const target = sketchInputOf(source);
    if (target && eligibleTarget(target, input)) yield { source, target };
  }
}

const eligibleTarget = (target: SketchInput, input: SketchInput) =>
  basePlane(target) === input.plane && target.shape !== "slot" && target.shape !== "polygon";

function movingOutline(input: SketchInput) {
  if (input.shape === "path") return input.segments.every((s) => s.kind !== "bezier");
  return input.shape === "circle" || input.shape === "line";
}

export function canLink(draft: Drawing, hasGeometry: boolean) {
  const { input } = draft;
  if (draft.pending) return false;
  if (input.links?.length) return true;
  if (!hasGeometry || !basePlane(input)) return false;
  return movingOutline(input) && !earlier(draft).next().done;
}

function picks(draft: Drawing, input: SketchInput, step?: Step) {
  const shape = readSketch(input, draft.base.design);
  const outline = shape && outlineOf(shape);
  return outline ? linkPicks(input, outline, step) : [];
}

export function movingOptions(mode: LinkDraft, kind: LinkKind) {
  return mode.moving.filter((pick) => mode.fixed.some((fixed) => compatible(kind, pick, fixed)));
}

export function fixedOptions(mode: LinkDraft, kind: LinkKind, moving: LinkPick) {
  return mode.fixed.filter((fixed) => compatible(kind, moving, fixed));
}

export function selectPair(mode: LinkDraft, kind: LinkKind, moving = movingOptions(mode, kind)[0]) {
  if (!moving) return mode;
  const options = fixedOptions(mode, kind, moving);
  const previous = mode.pair?.fixed;
  const fixed = previous && options.includes(previous) ? previous : options[0];
  if (!fixed) return mode;
  const axis = mode.pair?.axis ?? mode.draft.input.construction?.[0]?.id;
  return { ...mode, pair: { kind, moving, fixed, axis }, issue: undefined };
}

/** Only expand earlier sketches when the picker opens, never on a pointer move. */
export function startLinks(draft: Drawing): LinkDraft {
  const moving = picks(draft, finished(draft));
  const fixed = [...earlier(draft)].flatMap(({ source, target }) => picks(draft, target, source));
  const mode: LinkDraft = { phase: "links", draft, moving, fixed, kinds: [], pair: undefined };
  const kinds = (Object.keys(linkNames) as LinkKind[]).filter((kind) => movingOptions(mode, kind).length);
  const [first] = kinds;
  if (!first) return mode;
  const saved = draft.input.links?.[0];
  const initial = selectPair({ ...mode, kinds }, first);
  return saved ? reviewLink(initial, saved) : initial;
}

function reviewLink(mode: LinkDraft, link: SketchLink) {
  const moving = mode.moving.find((pick) => pick.curve.item === link.item && pick.point === link.point);
  const fixed = mode.fixed.find(
    (pick) => pick.step === link.target.step && pick.curve.item === link.target.item && pick.point === link.targetPoint,
  );
  if (!moving || !fixed || !compatible(link.kind, moving, fixed)) return mode;
  return { ...mode, pair: { kind: link.kind, moving, fixed, axis: link.axis } };
}

function linkOf(pair: Pair): SketchLink | string {
  const { kind, moving, fixed, axis } = pair;
  if (!fixed.step) return "Choose an earlier sketch.";
  if (kind === "symmetric" && !axis) return "Add a construction line to the moving sketch first.";
  if (kind !== "tangent") return writeLink(pair, fixed.step);
  const side = tangentSide(moving, fixed);
  if (!side && [moving, fixed].some((p) => p.curve.kind === "line"))
    return "The center lies on the line. Move it to one side before applying Tangent.";
  return writeLink(pair, fixed.step, side);
}

function writeLink({ kind, moving, fixed, axis }: Pair, step: string, side?: "left" | "right"): SketchLink {
  return {
    kind,
    item: moving.curve.item,
    target: { kind: "item", step, item: fixed.curve.item },
    ...(moving.point && { point: moving.point }),
    ...(fixed.point && { targetPoint: fixed.point }),
    ...(kind === "symmetric" && axis && { axis }),
    ...(side && { side }),
  };
}

function linked<D extends Drawing>(draft: D, links: readonly SketchLink[]): D {
  const { links: _, ...rest } = draft.input;
  return { ...draft, input: links.length ? { ...rest, links } : rest, hover: undefined, issue: undefined };
}

/** Release restores the original formulas, even when a target can no longer be built. */
export function removeLink({ draft }: LinkDraft, link: SketchLink) {
  return linked(
    draft,
    (draft.input.links ?? []).filter((item) => item !== link),
  );
}

export function previewLink({ draft, pair }: LinkDraft) {
  if (!pair) return "No compatible geometry. Check the earlier sketches on this plane.";
  const link = linkOf(pair);
  if (typeof link === "string") return link;
  const existing = draft.input.links ?? [];
  const key = linkKey(link);
  if (existing.some((item) => linkKey(item) === key)) return undefined;
  const next = linked(draft, [...existing, link]);
  const geometry = dimensionGeometry(next);
  if (!geometry) {
    const conflicts = existing.map((item) => linkNames[item.kind]).join(", ");
    return `${linkNames[pair.kind]} cannot join ${pair.moving.label} to ${pair.fixed.label}. Check ${conflicts || "the selected geometry and dimensions"}.`;
  }
  return { next: { ...next, area: areaWith(draft.area, geometry.curves) }, curves: geometry.curves };
}
