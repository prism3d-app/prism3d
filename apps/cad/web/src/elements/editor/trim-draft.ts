import type { Flat } from "../../engine/engine";
import { difference, length } from "../../engine/flat";
import { angleAt } from "../../sketch/crossings";
import { readSketch } from "../../sketch/sketch";
import { type Boundary, chainStops, type Stop } from "../../sketch/trim";
import { guidesOf } from "./construction-guides";
import type { LineDraft } from "./line-draft";
import { angleText, lengthText, type PathDraft } from "./path-draft";
import { linkedCurves } from "./projection-source";
import { sizeIn } from "./sketch-input";
import type { Drawing } from "./sketch-mode";

type Chain = LineDraft | PathDraft;
type ChainInput = Chain["input"];

/** A stop with what to call it and the sketch as it would be. */
export interface Offer extends Stop {
  readonly label: string;
  /** Where the end would be, in the design's units. */
  readonly where: string;
  readonly input: ChainInput;
}

/** The ends of the open chain being cut back to, or carried on to, something they meet. */
export interface TrimDraft {
  readonly phase: "trim";
  readonly draft: Chain;
  readonly offers: readonly Offer[];
  /** The stop the list has chosen, by its place among the offers. */
  readonly chosen: number;
}

const isChain = (draft: Drawing): draft is Chain => draft.phase === "line" || draft.phase === "path";

/** Only an open chain has ends to change. */
export const canTrim = (draft: Drawing): draft is Chain =>
  isChain(draft) && !draft.pending && draft.input.close === undefined && draft.input.segments.length > 0;

const degrees = (radians: number) => (radians * 180) / Math.PI;

/** The segment with its new size. A line keeps its angle, and an arc its radius and centre. */
function resized<S extends ChainInput["segments"][number]>(segment: S, { curve, end, at, travel }: Stop): S {
  if (curve.kind === "line") return { ...segment, length: lengthText(travel) };
  const sweep = angleText(Math.sign(curve.sweep) * degrees(travel));
  return end === "end"
    ? { ...segment, sweep }
    : { ...segment, sweep, start: angleText(degrees(angleAt(curve.centre, at))) };
}

/** The sketch with one end at the stop. Sizes are saved as numbers, because the stop is a place and not a formula. */
function stoppedAt(input: ChainInput, stop: Stop): ChainInput {
  const segments = input.segments.map((segment) => (segment.id === stop.item ? resized(segment, stop) : segment));
  // A line's start is the chain's own first point. An arc keeps its centre, which is where a chain that starts
  // with one is anchored.
  const moved = stop.end === "start" && stop.curve.kind === "line";
  const anchor = moved ? { x: lengthText(stop.at[0]), y: lengthText(stop.at[1]) } : {};
  return { ...input, ...anchor, segments } as ChainInput;
}

function boundariesOf(draft: Chain): readonly Boundary[] {
  const guides = guidesOf(draft).map((curve, at) => ({ label: `construction line ${at + 1}`, curve }));
  const edges = linkedCurves(draft).flatMap((curve, at) =>
    curve ? [{ label: `projected edge ${at + 1}`, curve }] : [],
  );
  return [...guides, ...edges];
}

function whereOf({ at }: Stop, { base }: Chain) {
  return `X ${sizeIn(at[0], base.design.units)}, Y ${sizeIn(at[1], base.design.units)}`;
}

function labelOf({ action, end, boundary }: Stop, where: string) {
  return `${action === "trim" ? "Trim" : "Extend"} the ${end} ${action === "trim" ? "at" : "to"} ${boundary} · ${where}`;
}

export function startTrim(draft: Drawing): TrimDraft | undefined {
  if (!canTrim(draft)) return undefined;
  const { design } = draft.base;
  // Rounded corners take a little off the segments next to them; the ends are worked out without them.
  const { rounds: _, ...sharp } = draft.input;
  const shape = readSketch(sharp as ChainInput, design);
  const curves = shape && "curves" in shape ? shape.curves : [];
  const offers = chainStops(curves, boundariesOf(draft)).flatMap((stop): Offer[] => {
    const input = stoppedAt(draft.input, stop);
    // A stop that would leave no usable chain, such as no room for a rounded corner, is not offered.
    const where = whereOf(stop, draft);
    return readSketch(input, design) ? [{ ...stop, label: labelOf(stop, where), where, input }] : [];
  });
  return { phase: "trim", draft, offers, chosen: 0 };
}

/** Choose the stop nearest to a place on the sheet, when one is within reach. */
export function chooseAt(mode: TrimDraft, point: Flat, reach: number): TrimDraft {
  const [nearest] = mode.offers
    .map(({ at }, place) => ({ place, away: length(difference(at, point)) }))
    .filter(({ away }) => away <= reach)
    .sort((a, b) => a.away - b.away);
  return nearest ? { ...mode, chosen: nearest.place } : mode;
}

/** Change the end to the chosen stop, and look for the stops of the chain as it is then. */
export function applyStop(mode: TrimDraft): TrimDraft {
  const offer = mode.offers[mode.chosen];
  if (!offer) return mode;
  const draft = { ...mode.draft, input: offer.input, issue: undefined } as Chain;
  return startTrim(draft) ?? mode;
}
