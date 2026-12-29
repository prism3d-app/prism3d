import { type Body, type Engine, EngineFailure, type Profile } from "../engine/engine";
import { directionOf, onPlane, SAME } from "../engine/outline";

/** A finite prism that extends just beyond the target's farthest possible point in the cut direction. */
export function throughDistance(engine: Pick<Engine, "bounds">, target: Body, profile: Profile, reverse: boolean) {
  const [low, high] = engine.bounds(target);
  const { x, y, z } = directionOf(profile);
  const at = onPlane(profile, [0, 0]);
  const sign = reverse ? -1 : 1;
  const direction = [x * sign, y * sign, z * sign] as const;
  const origin = [at.x, at.y, at.z] as const;
  let far = 0;
  for (const axis of [0, 1, 2] as const) {
    const component = direction[axis];
    if (component === 0) continue;
    const extreme = component > 0 ? high[axis] : low[axis];
    far += (extreme - origin[axis]) * component;
  }
  if (!Number.isFinite(far)) throw new EngineFailure("impossible");
  // At or behind the profile plane, the target cannot meet a one-sided prism with positive volume.
  if (far <= 0) return "no-material" as const;
  const distance = far + Math.max(SAME * 100, far * Number.EPSILON * 16);
  if (!Number.isFinite(distance)) throw new EngineFailure("impossible");
  return distance;
}
