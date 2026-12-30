import { pointOnArc, radialPoint } from "../engine/arc";
import { bezierSamples } from "../engine/bezier";
import type { Curve, Flat, Profile } from "../engine/engine";
import { onPlane } from "../engine/outline";

/** Bound sampling work independently of the radius or zoom. */
const FULL_TURN_SEGMENTS = 96;
const BEZIER_SEGMENTS = 48;

function vertices(curve: Curve): readonly Flat[] {
  if (curve.kind === "line") return [curve.from, curve.to];
  if (curve.kind === "bezier") return bezierSamples(curve, BEZIER_SEGMENTS);
  if (curve.kind === "circle")
    return Array.from({ length: FULL_TURN_SEGMENTS + 1 }, (_, at) =>
      radialPoint(curve.centre, curve.radius, (360 * at) / FULL_TURN_SEGMENTS),
    );
  const count = Math.max(2, Math.ceil((Math.abs(curve.sweep) * FULL_TURN_SEGMENTS) / (2 * Math.PI)));
  return Array.from({ length: count + 1 }, (_, at) => pointOnArc(curve, at / count));
}

/** Independent line pairs on the exact frame used by the build, without closing open chains. */
export function sketchLines(profile: Profile) {
  const points: number[] = [];
  for (const curve of profile.curves) {
    const [first, ...rest] = vertices(curve);
    if (!first) continue;
    let previous = onPlane(profile, first);
    for (const point of rest) {
      const next = onPlane(profile, point);
      points.push(previous.x, previous.y, previous.z, next.x, next.y, next.z);
      previous = next;
    }
  }
  const lines = new Float32Array(points);
  return lines.length && lines.every(Number.isFinite) ? lines : undefined;
}

// Leave solid drawing unaffected by an unusually large set of sketches.
const MAX_COORDINATES = 250_000 * 6;

export class SketchLines {
  readonly #cached = new WeakMap<Profile, Float32Array>();

  draw(sketches: ReadonlyMap<string, Profile>) {
    const outlines = new Map<string, Float32Array>();
    let count = 0;
    for (const [id, profile] of sketches) {
      const lines = this.#cached.get(profile) ?? sketchLines(profile);
      if (!lines) continue;
      if (count + lines.length > MAX_COORDINATES) break;
      this.#cached.set(profile, lines);
      outlines.set(id, lines);
      count += lines.length;
    }
    return outlines;
  }
}
