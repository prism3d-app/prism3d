import type { Design } from "../design/design";
import type { Input } from "../design/fields";
import { evaluate } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import { arcCurve, pointOnArc, radialPoint } from "../engine/arc";
import type { ArcCurve, Flat, Plane, Profile } from "../engine/engine";
import { difference, length } from "../engine/flat";
import { SAME } from "../engine/outline";
import { type LineCurve, profileIssue, usableLine } from "../engine/profile";

export type SlotAt<T> = {
  readonly shape: "slot";
  readonly plane: Plane;
  /** The first cap's centre, in the sketch plane. */
  readonly x: T;
  readonly y: T;
  readonly spacing: T;
  readonly width: T;
  /** The signed angle from the plane's positive x axis toward the second cap, in degrees. */
  readonly angle: T;
};

export type SlotShape = SlotAt<number> & {
  readonly curves: readonly [LineCurve, ArcCurve, LineCurve, ArcCurve];
  readonly overallLength: number;
};

export function invalidSlot(input: Input) {
  const required = ["spacing", "width", "angle"];
  return [...required, "height", "diameter", "segments", "close"].find(
    (key) => Object.hasOwn(input, key) !== required.includes(key),
  );
}

function keepsOffset(point: Flat, origin: Flat, size: number, degrees: number) {
  const expected = radialPoint([0, 0], size, degrees);
  return length(difference(difference(point, origin), expected)) <= SAME;
}

function cap(item: string, centre: Flat, radius: number, start: number) {
  const arc = arcCurve(item, centre, radius, start, 180);
  if (!arc) return undefined;
  // A rounded endpoint or midpoint can still form an arc, but not the specified semicircle.
  return [arc.from, pointOnArc(arc, 0.5), arc.to].every((point, index) =>
    keepsOffset(point, centre, radius, start + index * 90),
  )
    ? arc
    : undefined;
}

export function slotShape(input: SlotAt<number>): SlotShape | undefined {
  const { x, y, spacing, width, angle } = input;
  const overallLength = spacing + width;
  if (!(overallLength > Math.max(spacing, width)) || !Number.isFinite(overallLength)) return undefined;

  const first: Flat = [x, y];
  // Reduce the angle before quarter-turns are added, so they cannot disappear at a large angle.
  const axis = angle % 360;
  const last = radialPoint(first, spacing, axis);
  if (!usableLine(first, last) || !keepsOffset(last, first, spacing, axis)) return undefined;
  const start = cap("cap_start", first, width / 2, axis + 90);
  const end = cap("cap_end", last, width / 2, axis - 90);
  if (!start || !end) return undefined;

  // Both tangents use the authoritative end points from the caps, making a closed loop.
  const curves: SlotShape["curves"] = [
    { kind: "line", item: "side_a", from: start.to, to: end.from },
    end,
    { kind: "line", item: "side_b", from: end.to, to: start.from },
    start,
  ];
  return profileIssue({ curves }) === undefined ? { ...input, curves, overallLength } : undefined;
}

export function slotProfile(input: SlotAt<number>): Profile | undefined {
  const slot = slotShape(input);
  return slot && { plane: slot.plane, offset: 0, curves: slot.curves };
}

export function readSlot(input: SlotAt<string>, design: Design): SlotShape | undefined {
  const parameters = parameterValues(design.parameters);
  if (!parameters.ok) return undefined;
  const length = (text: string) => evaluate(text, "length", parameters.values);
  const x = length(input.x);
  const y = length(input.y);
  const spacing = length(input.spacing);
  const width = length(input.width);
  const angle = evaluate(input.angle, "angle", parameters.values);
  return x.ok && y.ok && spacing.ok && width.ok && angle.ok
    ? slotShape({
        shape: input.shape,
        plane: input.plane,
        x: x.value,
        y: y.value,
        spacing: spacing.value,
        width: width.value,
        angle: angle.value,
      })
    : undefined;
}
