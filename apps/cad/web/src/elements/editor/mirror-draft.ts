import type { Curve, Flat } from "../../engine/engine";
import { difference } from "../../engine/flat";
import type { LineCurve } from "../../engine/profile";
import {
  type ChainCurve,
  type Joined,
  joinMirror,
  type MirrorLine,
  mirrorCurve,
  mirrorNames,
} from "../../sketch/mirror";
import { readSketch, type SketchInput } from "../../sketch/sketch";
import { guidesOf } from "./construction-guides";
import { linkedRadius } from "./link-fields";
import { finished, outlineOf } from "./offset-draft";
import { anchorOf, chainInput, keptFrom, lineOf, segmentOf } from "./offset-input";
import { convertLine, lengthText } from "./path-draft";
import { distanceTo } from "./projection-pick";
import { linkedCurves } from "./projection-source";
import type { Beside } from "./sketch-beside";
import type { Drawing } from "./sketch-mode";
import { planeAxes } from "./sketch-sheet";

export type Result = "new" | "join";

/** A straight line the outline can be mirrored across, and where it is drawn when it has ends. */
export interface Mirror extends MirrorLine {
  readonly label: string;
  readonly curve?: LineCurve;
}

/** The open sketch's outline being drawn again as its mirror image, before anything is changed. */
export interface MirrorDraft extends Beside {
  readonly phase: "mirror";
  /** Its outline as it is drawn, rounded corners included. */
  readonly curves: readonly Curve[];
  readonly closed: boolean;
  readonly mirrors: readonly Mirror[];
  /** The mirror the list has chosen, by its place among them. */
  readonly chosen: number;
  readonly result: Result;
}

export const mirrorStart = "#cad-mirror-line";
export const mirrorTool = ".cad-sketch-mirror";

const straight = (curve: Curve | undefined): curve is LineCurve => curve?.kind === "line";
const along = (label: string, curve: LineCurve): Mirror => ({
  label,
  curve,
  point: curve.from,
  along: difference(curve.to, curve.from),
});

/** The sheet's two axes, then every straight thing drawn on it: construction lines, projected edges and segments. */
function mirrorsOf(draft: Drawing, source: SketchInput, curves: readonly Curve[]): readonly Mirror[] {
  const [across, up] = source.face || source.placement ? ["U", "V"] : planeAxes[source.plane];
  const numbered = (name: string, lines: readonly (Curve | undefined)[]) =>
    lines.flatMap((curve, at) => (straight(curve) ? [along(`${name} ${at + 1}`, curve)] : []));
  return [
    { label: `${across} axis`, point: [0, 0], along: [1, 0] },
    { label: `${up} axis`, point: [0, 0], along: [0, 1] },
    ...numbered("Construction line", guidesOf(draft)),
    ...numbered("Projected edge", linkedCurves(draft)),
    ...numbered("Segment", curves),
  ];
}

/** Mirror can add a second step, so it is not available during single-sketch insertion. */
export function startMirror(draft: Drawing): MirrorDraft | undefined {
  if (draft.pending || draft.insertion) return undefined;
  const source = finished(draft);
  const shape = readSketch(source, draft.base.design);
  const curves = shape && outlineOf(shape);
  if (!shape || !curves?.length) return undefined;
  const closed = !("open" in shape && shape.open);
  const mirrors = mirrorsOf(draft, source, curves);
  return { phase: "mirror", draft, source, curves, closed, mirrors, chosen: 0, result: "new" };
}

export const canMirror = (draft: Drawing) => !!startMirror(draft);

/** Choose the mirror nearest to a place on the sheet, when one is within reach. An axis runs on past the sheet. */
export function mirrorAt(mode: MirrorDraft, point: Flat, reach: number): MirrorDraft {
  const away = ({ curve, point: on, along: [dx, dy] }: Mirror) =>
    curve ? distanceTo(curve, point) : Math.abs((point[0] - on[0]) * dy - (point[1] - on[1]) * dx);
  const [nearest] = mode.mirrors
    .map((mirror, place) => ({ place, away: away(mirror) }))
    .filter((found) => found.away <= reach)
    .sort((a, b) => a.away - b.away);
  return nearest ? { ...mode, chosen: nearest.place, issue: undefined } : mode;
}

export type Reason = "closed" | "apart" | "crossing" | "kind" | "unusable";
export type Outcome =
  | { readonly ok: true; readonly input: SketchInput; readonly curves: readonly Curve[]; readonly closes: boolean }
  | { readonly ok: false; readonly reason: Reason };
const refused = (reason: Reason): Outcome => ({ ok: false, reason });

const isChain = (curves: readonly Curve[]): curves is readonly ChainCurve[] =>
  curves.every(({ kind }) => kind !== "circle");

/** The image as a sketch of its own, in the same place. Its items keep the names they have in this sketch. */
function besideInput({ source, curves, closed }: MirrorDraft, mirror: Mirror): SketchInput | undefined {
  const image = curves.map((curve) => mirrorCurve(mirror, curve));
  const [rim] = image;
  if (source.shape === "circle" && rim?.kind === "circle") {
    const [x, y] = rim.centre.map(lengthText);
    const diameter = linkedRadius(source, "rim") ? lengthText(2 * rim.radius) : source.diameter;
    return x && y ? { ...keptFrom(source, false), shape: "circle", x, y, diameter } : undefined;
  }
  return isChain(image) ? chainInput(source, image, closed, false) : undefined;
}

type Chain = Extract<SketchInput, { shape: "line" | "path" }>;
type Met = Extract<Joined, { ok: true }>;
const isOpenChain = (source: SketchInput): source is Chain => source.shape === "line" || source.shape === "path";
const taken = (source: Chain) => [
  source.close ?? "",
  ...[...source.segments, ...(source.rounds ?? [])].map(({ id }) => id),
];

/**
 * The chain with its image written after or before it as numbers. What was drawn keeps its segments just as they
 * are, formulas included. A chain of lines stays one unless the image has an arc in it.
 */
function written(source: Chain, { added, before, closed }: Met, close: string): Chain {
  const base = { ...source, ...(before && anchorOf(added)), ...(closed && { close }) };
  const order = <S>(own: readonly S[], more: readonly S[]) => (before ? [...more, ...own] : [...own, ...more]);
  if (base.shape === "line" && added.every(({ kind }) => kind === "line"))
    return {
      ...base,
      segments: order(
        base.segments,
        added.map((curve) => lineOf(curve, curve.item)),
      ),
    };
  const path = base.shape === "line" ? convertLine(base) : base;
  return {
    ...path,
    segments: order(
      path.segments,
      added.map((curve) => segmentOf(curve, curve.item)),
    ),
  };
}

/** The open chain carried on by its image, or why the two cannot be one chain. */
function joinedInput({ source, curves, closed, draft }: MirrorDraft, mirror: Mirror) {
  if (closed || !isOpenChain(source) || !isChain(curves)) return "closed";
  const items = curves.map(({ item }) => item);
  const [close = "", ...image] = mirrorNames(["close", ...items], [...items, ...taken(source)]);
  const joined = joinMirror(curves, mirror, image);
  if (!joined.ok) return joined.issue;
  const input = written(source, joined, close);
  // A saved sketch keeps its kind.
  if (draft.step && input.shape !== source.shape) return "kind";
  return { input, added: joined.added, closes: joined.closed };
}

function joinedOutcome(mode: MirrorDraft, mirror: Mirror): Outcome {
  const joined = joinedInput(mode, mirror);
  if (typeof joined === "string") return refused(joined);
  const { input, added: curves, closes } = joined;
  return readSketch(input, mode.draft.base.design) ? { ok: true, input, curves, closes } : refused("unusable");
}

function besideOutcome(mode: MirrorDraft, mirror: Mirror): Outcome {
  const input = besideInput(mode, mirror);
  // The preview is read back from the sketch, so it shows exactly what would be built.
  const shape = input && readSketch(input, mode.draft.base.design);
  const curves = shape && outlineOf(shape);
  return input && curves ? { ok: true, input, curves, closes: false } : refused("unusable");
}

/** The image across the chosen mirror, as the sketch it would be saved as, or why there is none. */
export function mirrorOf(mode: MirrorDraft): Outcome {
  const mirror = mode.mirrors[mode.chosen];
  if (!mirror) return refused("unusable");
  return mode.result === "join" ? joinedOutcome(mode, mirror) : besideOutcome(mode, mirror);
}

/** Why this chain and its image cannot be one chain across the chosen mirror, if they cannot. */
export function joinIssue(mode: MirrorDraft) {
  const outcome = mirrorOf({ ...mode, result: "join" });
  return outcome.ok ? undefined : outcome.reason;
}
