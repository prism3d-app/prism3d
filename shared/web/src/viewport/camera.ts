import { type Bounds, center, corners, dot, subtract, type Vector } from "./geometry";

export const VIEWS = ["3d", "top", "front", "right", "back", "left", "bottom"] as const;
export type StandardView = (typeof VIEWS)[number];
export interface Insets {
  readonly left?: number;
  readonly right?: number;
  readonly top?: number;
  readonly bottom?: number;
}

type Pair = readonly [number, number];
const angles: Record<StandardView, Pair> = {
  "3d": [-Math.PI / 3, Math.PI / 5],
  top: [-Math.PI / 2, Math.PI / 2],
  front: [-Math.PI / 2, 0],
  right: [0, 0],
  back: [Math.PI / 2, 0],
  left: [Math.PI, 0],
  bottom: [-Math.PI / 2, -Math.PI / 2],
};
const ORBIT_RADIANS_PER_PIXEL = Math.PI / 360;
const FIT_FRACTION = 0.85;
const MIN_SPAN_MM = 0.001;

export interface Camera {
  readonly angles: Pair;
  readonly target: Vector;
  /** CSS pixels per millimetre. */
  readonly scale: number;
  /** Target's pixel offset from the center of the canvas, +Y up. */
  readonly offset: Pair;
}

export const HOME: Camera = { angles: angles["3d"], target: [0, 0, 0], scale: 1, offset: [0, 0] };

export function axes([azimuth, elevation]: Pair): readonly [right: Vector, up: Vector, toward: Vector] {
  const x = Math.cos(azimuth);
  const y = Math.sin(azimuth);
  const z = Math.sin(elevation);
  const horizontal = Math.cos(elevation);
  return [
    [-y, x, 0],
    [-x * z, -y * z, horizontal],
    [x * horizontal, y * horizontal, z],
  ];
}

export function orbit(camera: Camera, x: number, y: number): Camera {
  const [azimuth, elevation] = camera.angles;
  return {
    ...camera,
    angles: [
      (azimuth - x * ORBIT_RADIANS_PER_PIXEL) % (2 * Math.PI),
      Math.max(-Math.PI / 2, Math.min(Math.PI / 2, elevation + y * ORBIT_RADIANS_PER_PIXEL)),
    ],
  };
}

export function pan(camera: Camera, x: number, y: number): Camera {
  const [right, up] = axes(camera.angles);
  const [a, b, c] = camera.target;
  return {
    ...camera,
    target: [
      a + (y * up[0] - x * right[0]) / camera.scale,
      b + (y * up[1] - x * right[1]) / camera.scale,
      c + (y * up[2] - x * right[2]) / camera.scale,
    ],
  };
}

export function zoom(camera: Camera, factor: number): Camera {
  return { ...camera, scale: Math.max(1e-8, Math.min(1e8, camera.scale * factor)) };
}

export const standardView = (camera: Camera, view: StandardView): Camera => ({ ...camera, angles: angles[view] });

function usable(total: number, start = 0, end = 0): Pair {
  start = Math.max(0, Math.min(total, start));
  end = Math.max(0, Math.min(total, end));
  return start + end < total ? [total - start - end, (start - end) / 2] : [total, 0];
}

export function fit(camera: Camera, bounds: Bounds, [width, height]: Pair, insets: Insets): Camera {
  const target = center(bounds);
  const [right, up] = axes(camera.angles);
  const points = corners(bounds).map((point) => subtract(point, target));
  const span = (axis: Vector) => 2 * Math.max(MIN_SPAN_MM / 2, ...points.map((p) => Math.abs(dot(p, axis))));
  const [usableWidth, x] = usable(width, insets.left, insets.right);
  const [usableHeight, y] = usable(height, insets.bottom, insets.top);
  return {
    ...camera,
    target,
    scale: FIT_FRACTION * Math.min(usableWidth / span(right), usableHeight / span(up)),
    offset: [x, y],
  };
}

/** Model-independent projection; depth encloses the scene without changing its screen position. */
export function projection(camera: Camera, [width, height]: Pair, bounds: Bounds | null, caps: Bounds | null = null) {
  const [right, up, toward] = axes(camera.angles);
  const { target, scale, offset } = camera;
  const reach = (box: Bounds | null) =>
    box ? Math.max(...corners(box).map((p) => Math.abs(dot(toward, subtract(p, target))))) : 0;
  const depth = bounds || caps ? Math.max(reach(bounds), reach(caps)) : 1;
  const x = (2 * scale) / width;
  const y = (2 * scale) / height;
  const z = -0.99 / Math.max(depth, MIN_SPAN_MM);
  // Column-major, as passed to the GL uniform.
  return new Float32Array([
    right[0] * x,
    up[0] * y,
    toward[0] * z,
    0,
    right[1] * x,
    up[1] * y,
    toward[1] * z,
    0,
    right[2] * x,
    up[2] * y,
    toward[2] * z,
    0,
    (2 * offset[0]) / width,
    (2 * offset[1]) / height,
    0,
    1,
  ]);
}

/** How the model lies on the canvas, for finding what is at a place on it. */
export interface Sight {
  /** CSS pixels from the left and top of the canvas, then millimetres toward the viewer. */
  readonly place: (point: Vector) => Vector;
  /** A point on the line that is seen as one place on the canvas. The line runs along `toward`. */
  readonly under: (x: number, y: number) => Vector;
  readonly toward: Vector;
  /** CSS pixels per millimetre. */
  readonly scale: number;
}

export function sightOf({ angles: turned, target, scale, offset }: Camera, [width, height]: Pair): Sight {
  const [right, up, toward] = axes(turned);
  const x = width / 2 + offset[0];
  const y = height / 2 - offset[1];
  return {
    toward,
    scale,
    place: (point) => {
      const from = subtract(point, target);
      return [x + dot(right, from) * scale, y - dot(up, from) * scale, dot(toward, from)];
    },
    under: (across, down) => {
      const [a, b] = [(across - x) / scale, (y - down) / scale];
      const at = (axis: 0 | 1 | 2) => target[axis] + right[axis] * a + up[axis] * b;
      return [at(0), at(1), at(2)];
    },
  };
}
