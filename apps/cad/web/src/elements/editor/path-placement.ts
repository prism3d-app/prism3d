import { MAX_PATH_SEGMENTS } from "../../sketch/path";
import { angleText, lengthText, nextId, type PathDraft, prepared, resolved, type Segment } from "./path-draft";
import { type Corner, withUnit } from "./sketch-input";

export const direction = ([x, y]: Corner, [a, b]: Corner) => (Math.atan2(b - y, a - x) * 180) / Math.PI;
const span = ([x, y]: Corner, [a, b]: Corner) => Math.hypot(a - x, b - y);
const full = (degrees: number) => ((degrees % 360) + 360) % 360;

/** First the pointer picks the rim; once attached, it instead picks the centre relative to the fixed start. */
export function radialFields(draft: PathDraft, point: Corner) {
  const shape = resolved(draft);
  if (!shape) return undefined;
  const start = shape.curves.at(-1)?.to;
  const [centre, rim] = start ? [point, start] : [[shape.x, shape.y] as const, point];
  const length = span(centre, rim);
  return length > 0
    ? {
        ...draft.fields,
        radius: draft.fields.radius || lengthText(length),
        start: draft.fields.start || angleText(direction(centre, rim)),
      }
    : undefined;
}

function arcSegment(draft: PathDraft, point: Corner | undefined): Segment {
  const { fields, base, input } = draft;
  const arc = {
    kind: "arc",
    id: draft.edit ?? nextId(input),
    radius: withUnit(fields.radius ?? "", base.design.units),
    start: withUnit(fields.start || "0", "deg"),
    sweep: withUnit(fields.sweep ?? "", "deg"),
  } as const;
  if (arc.sweep || !point || !draft.radial) return arc;
  const probe = prepared(draft, { ...arc, sweep: "90 deg" })?.curve;
  if (probe?.kind !== "arc" || span(probe.centre, point) === 0) return arc;
  return { ...arc, sweep: angleText(full(direction(probe.centre, point) - direction(probe.centre, probe.from))) };
}

function lineSegment(draft: PathDraft, point: Corner | undefined): Segment | undefined {
  const shape = resolved(draft);
  if (!shape) return undefined;
  const { input, fields, base } = draft;
  const from = shape.curves.at(-1)?.to ?? [shape.x, shape.y];
  return {
    kind: "line",
    id: nextId(input),
    length: fields.length ? withUnit(fields.length, base.design.units) : lengthText(point ? span(from, point) : 0),
    angle: fields.angle ? withUnit(fields.angle, "deg") : angleText(point ? direction(from, point) : 0),
  };
}

export function pathPlacement(draft: PathDraft, point?: Corner) {
  const segment = draft.tool === "arc" ? arcSegment(draft, point) : lineSegment(draft, point);
  return segment && prepared(draft, segment);
}

export const limitReached = (draft: PathDraft) => draft.input.segments.length >= MAX_PATH_SEGMENTS;
