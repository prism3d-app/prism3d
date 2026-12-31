import { type Body, type Engine, EngineFailure, type Profile } from "../engine/engine";
import type { Failure } from "./failure";
import { throughDistance } from "./through";

export type FixedExtent = number | { readonly distance: number; readonly oppositeDistance: number };

/** Make one prism from the far side of the profile to its near side. Sweeping two
 * touching prisms would require a join and could change the names of their faces. */
export function extrusionSolid(
  engine: Pick<Engine, "extrude">,
  step: string,
  profile: Profile,
  extent: FixedExtent,
  reverse = false,
) {
  if (typeof extent === "number") {
    if (!(extent > 0)) throw new EngineFailure("impossible");
    return engine.extrude(step, profile, reverse ? -extent : extent);
  }
  const { distance, oppositeDistance } = extent;
  const span = distance + oppositeDistance;
  const offset = profile.offset - oppositeDistance;
  if (!(distance > 0 && oppositeDistance > 0 && Number.isFinite(span) && Number.isFinite(offset)))
    throw new EngineFailure("impossible");
  return engine.extrude(step, { ...profile, offset }, span);
}

export type CutRefusal = Extract<Failure, { reason: "cut" }>["outcome"];

/** Commit and preview accept exactly the same difference, irrespective of how either uses it. */
export function cutRemainder(
  engine: Pick<Engine, "volume">,
  original: Body,
  [result, ...other]: readonly Body[],
): Body | CutRefusal {
  if (!result) return "empty";
  if (other.length) return "split";
  const before = engine.volume(original);
  const removed = before - engine.volume(result);
  // Ignore roundoff in volume integration when the tool does not remove material.
  return removed > before * 1e-12 ? result : "no-material";
}

/** Both preview and replay build the same prism from the target before the cut. */
export function cutTool(
  engine: Pick<Engine, "extrude" | "bounds">,
  step: string,
  profile: Profile,
  target: Body,
  end: FixedExtent | "through",
  reverse = false,
) {
  const extent = end === "through" ? throughDistance(engine, target, profile, reverse) : end;
  return typeof extent === "string" ? extent : extrusionSolid(engine, step, profile, extent, reverse);
}
