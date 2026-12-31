import type { Input } from "../design/fields";
import type { FaceReference, Reference } from "../design/references";
import type { FlatFace, Profile } from "../engine/engine";
import { directionOf, onPlane, SAME } from "../engine/outline";
import { buildStep, type Made, type Site } from "./build-step";
import { StepFailure } from "./failure";

type ProfileRef = Extract<Reference, { kind: "step" }>;
type Target = Extract<Reference, { kind: "body" }>;
type BuildExtrusion = (
  site: Site,
  profile: Profile,
  extent: number | "through",
  target?: Target,
  reverse?: boolean,
) => Made;

const PARALLEL = 1e-9;
const field = "input.endFace";

function refuseFace(problem: "not-parallel" | "not-ahead" | "not-planar"): never {
  throw new StepFailure({ reason: "extrude-end-face", field, problem });
}

export function depthToFace(profile: Profile, face: FlatFace | undefined, reverse: boolean) {
  if (!face) return refuseFace("not-planar");
  const { x, y, z } = directionOf(profile);
  const [nx, ny, nz] = face.normal;
  const along = nx * x + ny * y + nz * z;
  // Compare the directions, not the sign of the outward face normal.
  const sideways = Math.hypot(y * nz - z * ny, z * nx - x * nz, x * ny - y * nx);
  if (!Number.isFinite(along) || along === 0 || !(sideways <= PARALLEL * Math.abs(along)))
    return refuseFace("not-parallel");
  const start = onPlane(profile, [0, 0]);
  const [fx, fy, fz] = face.point;
  const planeOffset = (fx - start.x) * nx + (fy - start.y) * ny + (fz - start.z) * nz;
  const depth = planeOffset / (reverse ? -along : along);
  if (!Number.isFinite(depth) || depth <= SAME) return refuseFace("not-ahead");
  return depth;
}

/** Reject the same faces in the repair picker that native replay would reject. */
export function acceptsEndFace(profile: Profile, face: FlatFace | undefined, reverse: boolean) {
  try {
    depthToFace(profile, face, reverse);
    return true;
  } catch (error) {
    if (error instanceof StepFailure && error.failure.reason === "extrude-end-face") return false;
    throw error;
  }
}

const fields = {
  profile: { kind: "reference", to: ["step"] },
  distance: { kind: "formula", of: "length", optional: true },
  target: { kind: "reference", to: ["body"], optional: true },
  reverse: { kind: "flag", optional: true },
  end: { kind: "choice", from: ["through", "face"], optional: true },
  endFace: { kind: "reference", to: ["face"], optional: true },
} as const;

function invalidFace({ distance, endFace, target, reverse }: Input) {
  if (endFace === undefined) return "endFace";
  if (distance !== undefined) return "distance";
  return reverse !== undefined && target === undefined ? "reverse" : undefined;
}

export type FaceExtrudeInput = {
  readonly profile: ProfileRef;
  readonly end: "face";
  readonly endFace: FaceReference;
  readonly target?: Target;
  readonly reverse?: boolean;
};

export function extrudeEndFace(build: BuildExtrusion, invalidLegacy: (input: Input) => string | undefined) {
  return buildStep({
    type: "extrude",
    version: 5,
    fields,
    invalidField: (input) => {
      if (input["end"] === "face") return invalidFace(input);
      if (input["endFace"] !== undefined) return "endFace";
      return invalidLegacy(input);
    },
    run({ profile, end, distance, endFace, target, reverse }, site) {
      const sketch = site.sketch(profile);
      const extent = endFace
        ? depthToFace(sketch, site.flatFace(endFace), reverse === true)
        : end === "through"
          ? end
          : (distance ?? 0);
      return build(site, sketch, extent, target, reverse);
    },
  });
}
