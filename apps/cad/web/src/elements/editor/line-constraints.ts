import type { Units } from "../../design/design";
import type { Curve } from "../../engine/engine";
import type { LineCurve } from "../../engine/profile";
import type { LineAxis, LineSegment } from "../../sketch/line";
import type { LineDraft, LineField } from "./line-draft";
import { angleText, lengthText, type PathDraft } from "./path-draft";
import type { Relation } from "./relation-draft";
import { withoutRelation } from "./relation-release";
import { type Corner, withUnit } from "./sketch-input";

type Chain = LineDraft | PathDraft;
type LineFields = Readonly<Partial<Record<LineField, string>>>;

export interface Suggestions {
  readonly suggestionsOff?: boolean;
  readonly conflict?: LineAxis | undefined;
}

function drivingFields(length?: string, angle?: string): LineSegment<string>["driving"] {
  if (length) return angle ? "both" : "length";
  return angle ? "angle" : undefined;
}

export function lineSizes(fields: LineFields, units: Units, from: Corner, to?: Corner) {
  const dx = to ? to[0] - from[0] : 0;
  const dy = to ? to[1] - from[1] : 0;
  const length = fields.length?.trim() ? withUnit(fields.length, units) : undefined;
  const angle = fields.angle?.trim() ? withUnit(fields.angle, "deg") : undefined;
  const driving = drivingFields(length, angle);
  return {
    length: length ?? lengthText(Math.hypot(dx, dy)),
    angle: angle ?? angleText((Math.atan2(dy, dx) * 180) / Math.PI),
    ...(driving && { driving }),
  } as const;
}

// Within five degrees the axis is likely enough to offer, never to apply automatically.
const AXIS_SLOPE = Math.tan((5 * Math.PI) / 180);

export function suggestion({ from, to }: LineCurve) {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  if (Math.abs(dy) <= Math.abs(dx) * AXIS_SLOPE)
    return { axis: "horizontal", angle: dx < 0 ? "180 deg" : "0 deg" } as const;
  if (Math.abs(dx) <= Math.abs(dy) * AXIS_SLOPE)
    return { axis: "vertical", angle: dy < 0 ? "-90 deg" : "90 deg" } as const;
  return undefined;
}

export const axisNames = { horizontal: "Horizontal", vertical: "Vertical" } as const;
export type AxisOffer = NonNullable<ReturnType<typeof suggestion>>;

/** Keep a suggested endpoint available when the pointer leaves the sheet for the accept button. */
export function keepOffer(draft: Chain, preview: () => Curve | undefined) {
  if (draft.suggestionsOff || !draft.hover) return false;
  const curve = preview();
  return curve?.kind === "line" && !!suggestion(curve);
}

function release<S extends LineSegment<string>>(segment: S, id: string) {
  if (segment.id !== id) return segment;
  const { axis: _, ...free } = segment;
  return free;
}

function withoutAxis<D extends Chain>(draft: D, id: string): D {
  if (draft.phase === "line") {
    const segments = draft.input.segments.map((segment) => release(segment, id));
    return { ...draft, input: { ...draft.input, segments } };
  }
  const segments = draft.input.segments.map((segment) => (segment.kind === "line" ? release(segment, id) : segment));
  return { ...draft, input: { ...draft.input, segments } };
}

export function axisActions<D extends Chain>(
  current: () => D | undefined,
  show: (draft: D, focus?: string) => void,
  place: (point?: Corner, axis?: AxisOffer) => void,
  preview: (draft: D, point?: Corner) => Curve | undefined,
) {
  function accept(point?: Corner) {
    const draft = current();
    if (!draft || draft.pending || draft.suggestionsOff) return false;
    const curve = preview(draft, point ?? draft.hover);
    const offered = curve?.kind === "line" && suggestion(curve);
    if (!offered) return false;
    if (draft.fields.angle?.trim()) show({ ...draft, conflict: offered.axis });
    else place(point, offered);
    return true;
  }
  return {
    toggle() {
      const draft = current();
      if (draft) show({ ...draft, suggestionsOff: !draft.suggestionsOff, conflict: undefined });
    },
    accept: () => accept(),
    endpoint(point: Corner, shiftKey: boolean) {
      if (!shiftKey || !accept(point)) place(point);
    },
    remove(id: string) {
      const draft = current();
      if (draft && !draft.pending) show(withoutAxis(draft, id), ".cad-editor-sketch-confirm");
    },
    removeRelation(relation: Relation) {
      const draft = current();
      if (draft && !draft.pending) show(withoutRelation(draft, relation), ".cad-editor-sketch-confirm");
    },
  };
}

export type AxisActions = ReturnType<typeof axisActions>;
