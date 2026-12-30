import { usableArc } from "./arc";
import type { Curve, EdgeCurve, FaceFrame, Flat, Plane, Point, Profile } from "./engine";
import { planeAxes } from "./face-frame";
import { usableLine } from "./profile";

/** How far a circle's direction can lean from the sketch plane's and still be drawn as a circle there. */
const LEAN = 1e-9;
const FULL_TURN = 2 * Math.PI;

const dot = ([x, y, z]: Point, [a, b, c]: Point) => x * a + y * b + z * c;
const leanOf = ([x, y, z]: Point, [a, b, c]: Point) => Math.hypot(y * c - z * b, z * a - x * c, x * b - y * a);

/** The axes of the plane a sketch is drawn on. */
export function frameOf({ plane, frame }: { readonly plane: Plane; readonly frame?: Profile["frame"] }): FaceFrame {
  if (frame) return frame;
  const [right, up, normal] = planeAxes[plane];
  return { origin: [0, 0, 0], right, up, normal };
}

/** Where a place in space lands when it is dropped straight onto the plane. */
function dropped({ origin, right, up }: FaceFrame, [x, y, z]: Point): Flat {
  const from: Point = [x - origin[0], y - origin[1], z - origin[2]];
  return [dot(from, right) + 0, dot(from, up) + 0];
}

const angleOf = (centre: Flat, [x, y]: Flat) => Math.atan2(y - centre[1], x - centre[0]);
const turn = (angle: number) => ((angle % FULL_TURN) + FULL_TURN) % FULL_TURN;

type Circle = Extract<EdgeCurve, { kind: "circle" }>;

function projectLine(item: string, edge: Extract<EdgeCurve, { kind: "line" }>, frame: FaceFrame): Curve | undefined {
  const [from, to] = [dropped(frame, edge.from), dropped(frame, edge.to)];
  return usableLine(from, to) ? { kind: "line", item, from, to } : undefined;
}

/** A circle keeps its shape only when it is seen along its own direction, from either side. */
function facesPlane({ axis, radius, centre }: Circle, frame: FaceFrame) {
  const faces = leanOf(axis, frame.normal) <= LEAN * Math.hypot(...axis);
  return faces && radius > 0 && Number.isFinite(radius) && dropped(frame, centre).every(Number.isFinite);
}

function projectArc(
  item: string,
  { radius, centre: middle }: Circle,
  ends: NonNullable<Circle["ends"]>,
  frame: FaceFrame,
) {
  const centre = dropped(frame, middle);
  const [from, through, to] = [dropped(frame, ends[0]), dropped(frame, ends[1]), dropped(frame, ends[2])];
  const start = angleOf(centre, from);
  const whole = turn(angleOf(centre, to) - start);
  // The place between the ends is on the part that is kept, which settles the way round.
  const sweep = turn(angleOf(centre, through) - start) < whole ? whole : whole - FULL_TURN;
  const arc = { kind: "arc", item, from, to, centre, radius, start, sweep } as const;
  return usableArc(arc) ? arc : undefined;
}

/**
 * An edge dropped straight onto a sketch plane. A straight edge stays straight, and a circle stays a circle only on
 * a plane that faces the same way. Anything else has no exact sketch curve, and is refused.
 */
export function projectEdge(item: string, edge: EdgeCurve, frame: FaceFrame): Curve | undefined {
  if (edge.kind === "line") return projectLine(item, edge, frame);
  if (!facesPlane(edge, frame)) return undefined;
  if (edge.ends) return projectArc(item, edge, edge.ends, frame);
  return { kind: "circle", item, centre: dropped(frame, edge.centre), radius: edge.radius };
}
