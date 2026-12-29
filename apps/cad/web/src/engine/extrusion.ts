import type { OcctKernel, ShapeHandle, Vec3 } from "occt-wasm";
import { type FaceName, faceNameOf } from "../design/names";
import { type Curve, EngineFailure, type Profile } from "./engine";
import { groups, type Named } from "./history";
import { directionOf, middleOf, onPlane, SAME } from "./outline";
import type { KeepShape } from "./parts";
import { profileIssue } from "./profile";

const distance = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function edgeOf(kernel: OcctKernel, profile: Profile, curve: Curve) {
  if (curve.kind === "line") return kernel.makeLineEdge(onPlane(profile, curve.from), onPlane(profile, curve.to));
  return kernel.makeCircleEdge(onPlane(profile, curve.centre), directionOf(profile), curve.radius);
}

/** Joining curves into an outline can copy them, so each is known again by its middle. */
function itemOf(kernel: OcctKernel, profile: Profile, edge: ShapeHandle) {
  const middle = kernel.getLinearCenterOfMass(edge);
  const curve = profile.curves.find((other) => distance(onPlane(profile, middleOf(other)), middle) < SAME);
  if (!curve) throw new Error("The engine lost track of a curve");
  return curve.item;
}

export function extruded(
  kernel: OcctKernel,
  keep: KeepShape,
  hashLimit: number,
  step: string,
  profile: Profile,
  length: number,
): Named {
  // The kernel would close the outline by itself and make a shape nobody drew. It never returns from a length of 0.
  if (profileIssue(profile) || !(Math.abs(length) > SAME)) throw new EngineFailure("impossible");
  const edges = profile.curves.map((curve) => keep(edgeOf(kernel, profile, curve)));
  const face = keep(kernel.makeFace(keep(kernel.makeWire(edges))));
  const items = kernel.getSubShapes(face, "edge").map((edge) => itemOf(kernel, profile, keep(edge)));
  const { x, y, z } = directionOf(profile);
  const hashes = kernel.subShapeHashes(face, "face", hashLimit);
  const history = kernel.extrudeWithHistory(face, x * length, y * length, z * length, hashes, hashLimit);
  const names: FaceName[][] = Array.from({ length: history.resultCounts[0] ?? 0 }, () => []);
  for (const place of history.firstShapeIndexed) names[place]?.push(faceNameOf(step, "start"));
  for (const place of history.lastShapeIndexed) names[place]?.push(faceNameOf(step, "end"));
  for (const { from, faces } of groups(history.edgeGeneratedIndexed)) {
    for (const place of faces) names[place]?.push(faceNameOf(step, "side", items[from]));
  }
  return { shape: history.result, names };
}
