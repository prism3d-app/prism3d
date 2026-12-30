import type { OcctKernel, ShapeHandle, Vec3 } from "occt-wasm";
import { type FaceName, faceNameOf } from "../design/names";
import { pointOnArc } from "./arc";
import { controlPoints, pointOnBezier } from "./bezier";
import { type Curve, EngineFailure, type Flat, type Profile } from "./engine";
import { groups, type Named } from "./history";
import { directionOf, onPlane, SAME } from "./outline";
import type { KeepShape } from "./parts";
import { profileIssue } from "./profile";

const distance = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function edgeOf(kernel: OcctKernel, profile: Profile, curve: Curve) {
  if (curve.kind === "circle")
    return kernel.makeCircleEdge(onPlane(profile, curve.centre), directionOf(profile), curve.radius);
  if (curve.kind === "bezier")
    return kernel.makeBezierEdge(controlPoints(curve).map((point) => onPlane(profile, point)));
  const from = onPlane(profile, curve.from);
  const to = onPlane(profile, curve.to);
  return curve.kind === "arc"
    ? kernel.makeArcEdge(from, onPlane(profile, pointOnArc(curve, 0.5)), to)
    : kernel.makeLineEdge(from, to);
}

function middleOf(curve: Exclude<Curve, { kind: "circle" }>): Flat {
  if (curve.kind === "bezier") return pointOnBezier(curve, 0.5);
  if (curve.kind === "arc") return pointOnArc(curve, 0.5);
  return [curve.from[0] / 2 + curve.to[0] / 2, curve.from[1] / 2 + curve.to[1] / 2];
}

/** The wire can copy edges. Match at mid-parameter, not at the centre of mass (off a curved edge). */
function itemOf(kernel: OcctKernel, edge: ShapeHandle, candidates: readonly { item: string; middle: Vec3 }[]) {
  const { first, last } = kernel.curveParameters(edge);
  const middle = kernel.curvePointAtParam(edge, (first + last) / 2);
  let best: string | undefined;
  let closest = SAME;
  for (const candidate of candidates) {
    const gap = distance(middle, candidate.middle);
    if (gap < closest) {
      closest = gap;
      best = candidate.item;
    }
  }
  if (best === undefined) throw new Error("The engine lost track of a curve");
  return best;
}

function wireItems(kernel: OcctKernel, keep: KeepShape, profile: Profile, face: ShapeHandle) {
  const edges = kernel.getSubShapes(face, "edge").map(keep);
  const [first] = profile.curves;
  // A circle can only appear on its own, with one edge carrying its name.
  if (first?.kind === "circle") return edges.map(() => first.item);
  const candidates = profile.curves.flatMap((curve) =>
    curve.kind === "circle" ? [] : [{ item: curve.item, middle: onPlane(profile, middleOf(curve)) }],
  );
  return edges.map((edge) => itemOf(kernel, edge, candidates));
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
  const items = wireItems(kernel, keep, profile, face);
  const { x, y, z } = directionOf(profile);
  const hashes = kernel.subShapeHashes(face, "face", hashLimit);
  const history = kernel.extrudeWithHistory(face, x * length, y * length, z * length, hashes, hashLimit);
  const names: FaceName[][] = Array.from({ length: history.resultCounts[0] ?? 0 }, () => []);
  for (const place of history.firstShapeIndexed) names[place]?.push(faceNameOf(step, "start"));
  for (const place of history.lastShapeIndexed) names[place]?.push(faceNameOf(step, "end"));
  for (const { from, faces } of groups(history.edgeGeneratedIndexed)) {
    const item = items[from];
    if (item === undefined) throw new Error("The engine lost track of a wall");
    for (const place of faces) names[place]?.push(faceNameOf(step, "side", item));
  }
  return { shape: history.result, names };
}
