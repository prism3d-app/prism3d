import type { Curve } from "../../engine/engine";
import { difference } from "../../engine/flat";
import type { ChainCurve } from "../../sketch/mirror";
import type { SketchInput } from "../../sketch/sketch";
import { angleText, lengthText } from "./path-draft";

const itemName = /^[a-z0-9_]{1,32}$/;
const degrees = (radians: number) => (radians * 180) / Math.PI;

/** A name for every segment and one spare. A segment keeps its own where a path can use it. */
function namesOf(curves: readonly ChainCurve[]) {
  const own = new Set(curves.map(({ item }) => item));
  const used = new Set<string>();
  let number = 0;
  const fresh = () => {
    do number++;
    while (own.has(`segment_${number}`));
    return `segment_${number}`;
  };
  const names = curves.map(({ item }) => {
    const name = itemName.test(item) && !used.has(item) ? item : fresh();
    used.add(name);
    return name;
  });
  return { names, spare: fresh() };
}

export function lineOf({ from, to }: ChainCurve, id: string) {
  const [dx, dy] = difference(to, from);
  return { id, length: lengthText(Math.hypot(dx, dy)), angle: angleText(degrees(Math.atan2(dy, dx))) };
}

function bezierOf({ handles: [first, second], to }: Extract<ChainCurve, { kind: "bezier" }>, id: string) {
  return {
    kind: "bezier",
    id,
    startHandleX: lengthText(first[0]),
    startHandleY: lengthText(first[1]),
    endHandleX: lengthText(second[0]),
    endHandleY: lengthText(second[1]),
    endX: lengthText(to[0]),
    endY: lengthText(to[1]),
  } as const;
}

/** One curve as a path segment that starts where the one before it ends. Its sizes are numbers. */
export function segmentOf(curve: ChainCurve, id: string) {
  if (curve.kind === "line") return { kind: "line", ...lineOf(curve, id) } as const;
  if (curve.kind === "bezier") return bezierOf(curve, id);
  const { radius, start, sweep } = curve;
  return {
    kind: "arc",
    id,
    radius: lengthText(radius),
    start: angleText(degrees(start)),
    sweep: angleText(degrees(sweep)),
  } as const;
}

/** The kind of sketch an offset of this one is: a circle stays a circle, a chain of lines stays one, and the rest is a path. */
export function shapeAfter(source: SketchInput, curves: readonly Curve[]) {
  if (source.shape === "circle") return "circle";
  return source.shape === "line" && curves.every(({ kind }) => kind === "line") ? "line" : "path";
}

/** What the new outline keeps of the sketch it came from: where it is, and its guides when it takes its place. */
export function keptFrom({ plane, face, placement, construction, projections }: SketchInput, guides: boolean) {
  return {
    plane,
    ...(face && { face }),
    ...(placement && { placement }),
    ...(guides && construction && { construction }),
    ...(guides && projections && { projections }),
  };
}

export function circleInput(source: Extract<SketchInput, { shape: "circle" }>, radius: number, guides: boolean) {
  const { x, y } = source;
  return { ...keptFrom(source, guides), shape: "circle", x, y, diameter: lengthText(2 * radius) } as const;
}

/** The segments to write, and the name that closes them: the chain's own closing line again when it had one. */
function closedBy(source: SketchInput, curves: readonly ChainCurve[], spare: string) {
  const closing = "close" in source ? source.close : undefined;
  const own = closing !== undefined && curves.length > 1 && curves.at(-1)?.item === closing;
  return own ? { drawn: curves.slice(0, -1), close: closing } : { drawn: curves, close: spare };
}

/** Where a chain is anchored: the start of a first line, or the centre of a first arc. */
export function anchorOf([first]: readonly ChainCurve[]) {
  const [x, y] = first?.kind === "arc" ? first.centre : (first?.from ?? [0, 0]);
  return { x: lengthText(x), y: lengthText(y) };
}

/**
 * The moved outline as a sketch of its own. Sizes are saved as numbers, because the offset is a place and not a
 * formula, and rounded corners are saved as the arcs they have become.
 */
export function chainInput(
  source: SketchInput,
  curves: readonly ChainCurve[],
  closed: boolean,
  guides: boolean,
): SketchInput {
  const { names, spare } = namesOf(curves);
  const { drawn, close } = closedBy(source, curves, spare);
  const base = { ...keptFrom(source, guides), ...anchorOf(drawn), ...(closed && { close }) };
  if (shapeAfter(source, curves) === "line")
    return { ...base, shape: "line", segments: drawn.map((curve, at) => lineOf(curve, names[at] ?? spare)) };
  return { ...base, shape: "path", segments: drawn.map((curve, at) => segmentOf(curve, names[at] ?? spare)) };
}
