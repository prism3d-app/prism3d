import type { Sight, Vector } from "@prism3d/shared/viewport";
import type { SketchFrame } from "../../build/build-step";
import { directionOf, onPlane } from "../../engine/outline";
import { along } from "../../section/plane";
import type { SketchShape } from "../../sketch/sketch";
import type { Corner } from "./sketch-input";

export type PreviewShape = SketchShape & { readonly frame?: SketchFrame | undefined };

export function inside(shape: SketchShape, [x, y]: Corner) {
  if (shape.shape === "line") {
    // A ray to the right toggles once per crossing; the half-open interval counts a vertex only once.
    return shape.curves.reduce((inArea, { from: [ax, ay], to: [bx, by] }) => {
      if (ay > y === by > y) return inArea;
      return x < ax + ((bx - ax) * (y - ay)) / (by - ay) ? !inArea : inArea;
    }, false);
  }
  const dx = x - shape.x;
  const dy = y - shape.y;
  return shape.shape === "circle"
    ? Math.hypot(dx, dy) <= shape.diameter / 2
    : dx >= 0 && dy >= 0 && dx <= shape.width && dy <= shape.height;
}

function center(shape: SketchShape): Corner {
  if (shape.shape === "line") {
    const count = shape.curves.length || 1;
    return shape.curves.reduce<Corner>(([x, y], { from }) => [x + from[0] / count, y + from[1] / count], [0, 0]);
  }
  return shape.shape === "circle" ? [shape.x, shape.y] : [shape.x + shape.width / 2, shape.y + shape.height / 2];
}

function outline(shape: SketchShape): readonly Corner[] {
  if (shape.shape === "line") return shape.curves.map(({ from }) => from);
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
  const points = outline(shape).map(base);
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
    sides: shape.shape !== "circle" ? lower.map((point, index) => `${point} ${upper[index]}`) : [],
    handle,
  };
}
