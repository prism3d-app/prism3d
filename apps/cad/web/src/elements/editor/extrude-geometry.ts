import type { Sight, Vector } from "@prism3d/shared/viewport";
import type { SketchFrame } from "../../build/build-step";
import { pointOnArc } from "../../engine/arc";
import { bezierReach, bezierSamples } from "../../engine/bezier";
import type { ArcCurve, BezierCurve } from "../../engine/engine";
import { directionOf, onPlane } from "../../engine/outline";
import { along } from "../../section/plane";
import type { SketchShape } from "../../sketch/sketch";
import type { Corner } from "./sketch-input";

export type PreviewShape = SketchShape & { readonly frame?: SketchFrame | undefined };

// Display/picking only. A quarter pixel is below the outline stroke; cap the work at extreme zoom.
const ARC_CHORD_ERROR_PX = 0.25;
const MAX_ARC_SEGMENTS = 256;

function arcInterior(arc: ArcCurve, pixelsPerMm: number) {
  const radiusPx = arc.radius * pixelsPerMm;
  // The sagitta for a chord of angle a is r * (1 - cos(a/2)) <= r * a² / 8.
  const angle = Math.min(Math.PI / 12, Math.sqrt((8 * ARC_CHORD_ERROR_PX) / radiusPx));
  const segments = Math.min(MAX_ARC_SEGMENTS, Math.max(2, Math.ceil(Math.abs(arc.sweep) / angle)));
  return Array.from({ length: segments - 1 }, (_, index) => pointOnArc(arc, (index + 1) / segments));
}

function bezierInterior(curve: BezierCurve, pixelsPerMm: number) {
  // Segments no longer than the square root of twice the length bend less than a quarter pixel.
  const segments = Math.min(MAX_ARC_SEGMENTS, Math.max(2, Math.ceil(Math.sqrt(2 * bezierReach(curve) * pixelsPerMm))));
  return bezierSamples(curve, segments).slice(1, -1);
}

/** Points along a curve between its ends, close enough to draw it. A line has none. */
function interior(curve: { readonly kind: "line" } | ArcCurve | BezierCurve, pixelsPerMm: number) {
  if (curve.kind === "line") return [];
  return curve.kind === "arc" ? arcInterior(curve, pixelsPerMm) : bezierInterior(curve, pixelsPerMm);
}

function crossesRay([ax, ay]: Corner, [bx, by]: Corner, [x, y]: Corner) {
  // A ray to the right toggles once per crossing; the half-open interval counts a vertex only once.
  return ay > y !== by > y && x < ax + ((bx - ax) * (y - ay)) / (by - ay);
}

function oddCrossings(curve: ArcCurve | BezierCurve, point: Corner, pixelsPerMm: number) {
  let previous = curve.from;
  let odd = false;
  for (const vertex of interior(curve, pixelsPerMm)) {
    odd = odd !== crossesRay(previous, vertex, point);
    previous = vertex;
  }
  return odd !== crossesRay(previous, curve.to, point);
}

export function inside(shape: SketchShape, point: Corner, pixelsPerMm = 1) {
  if ("curves" in shape) {
    if ("open" in shape && shape.open) return false;
    return shape.curves.reduce((odd, curve) => {
      const crossedOddTimes =
        curve.kind === "line" ? crossesRay(curve.from, curve.to, point) : oddCrossings(curve, point, pixelsPerMm);
      return odd !== crossedOddTimes;
    }, false);
  }
  const [x, y] = point;
  const dx = x - shape.x;
  const dy = y - shape.y;
  if (shape.shape === "circle") return Math.hypot(dx, dy) <= shape.diameter / 2;
  return inRange(dx, shape.width) && inRange(dy, shape.height);
}

const inRange = (length: number, limit: number) => length >= 0 && length <= limit;

function center(shape: SketchShape): Corner {
  if ("curves" in shape) {
    // Symmetric outlines such as slots balance these samples around their geometric center.
    const points = shape.curves.flatMap((curve) =>
      curve.kind === "arc" ? [curve.from, pointOnArc(curve, 0.5)] : [curve.from],
    );
    const count = points.length || 1;
    return points.reduce<Corner>(([x, y], [u, v]) => [x + u / count, y + v / count], [0, 0]);
  }
  return shape.shape === "circle" ? [shape.x, shape.y] : [shape.x + shape.width / 2, shape.y + shape.height / 2];
}

function outline(shape: SketchShape, pixelsPerMm: number): readonly Corner[] {
  if ("curves" in shape) {
    return shape.curves.flatMap((curve) => [curve.from, ...interior(curve, pixelsPerMm)]);
  }
  const { x, y } = shape;
  if (shape.shape === "rectangle") {
    const { width: w, height: h } = shape;
    return [
      [x, y],
      [x + w, y],
      [x + w, y + h],
      [x, y + h],
    ];
  }
  const r = shape.diameter / 2;
  return Array.from({ length: 64 }, (_, i) => {
    const at = (i * Math.PI) / 32;
    return [x + r * Math.cos(at), y + r * Math.sin(at)];
  });
}

export function extrusionGuide(shape: PreviewShape, distance: number, sight: Sight, reverse = false) {
  const plane = { plane: shape.plane, offset: 0, ...(shape.frame && { frame: shape.frame }) };
  const direction = directionOf(plane);
  const axis: Vector = reverse ? [-direction.x, -direction.y, -direction.z] : [direction.x, direction.y, direction.z];
  const base = (point: Corner): Vector => {
    const { x, y, z } = onPlane(plane, point);
    return [x, y, z];
  };
  const place = (point: Vector) => sight.place(point).slice(0, 2).join(",");
  const points = outline(shape, sight.scale).map(base);
  const lower = points.map(place);
  const upper = points.map((point) => place(along(point, axis, distance)));
  const start = base(center(shape));
  const tip = along(start, axis, distance);
  const [x, y] = sight.place(tip);
  const [a, b] = sight.place(along(tip, axis, 1));
  const span = Math.hypot(a - x, b - y);
  // A view looking along the normal hides it. Let an upward drag still increase depth.
  const handle =
    span < 0.16 * sight.scale
      ? { x, y, dx: 0, dy: -1, rate: 1 / sight.scale }
      : { x, y, dx: (a - x) / span, dy: (b - y) / span, rate: 1 / span };
  return {
    base: lower.join(" "),
    top: upper.join(" "),
    // Sample vertices smooth the rims, but do not introduce seams into the sides.
    sides: sideLines(
      shape,
      (from) => {
        const point = base(from);
        return `${place(point)} ${place(along(point, axis, distance))}`;
      },
      lower,
      upper,
    ),
    handle,
  };
}

function sideLines(
  shape: PreviewShape,
  placeSide: (from: Corner) => string,
  lower: readonly string[],
  upper: readonly string[],
) {
  if (shape.shape === "circle") return [];
  if ("curves" in shape) return shape.curves.map(({ from }) => placeSide(from));
  return lower.map((point, index) => `${point} ${upper[index]}`);
}
