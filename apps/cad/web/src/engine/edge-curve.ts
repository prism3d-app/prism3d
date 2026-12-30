import type { OcctKernel, ShapeHandle } from "occt-wasm";
import type { EdgeCurve } from "./engine";
import { point } from "./parts";

/** Check the kind before fetching the curve, which can copy a whole spline. */
export function edgeCurveOf(kernel: OcctKernel, edge: ShapeHandle): EdgeCurve | undefined {
  const kind = kernel.curveType(edge);
  if (kind !== "line" && kind !== "circle") return undefined;
  const curve = kernel.curveData(edge);
  const { first, last } = curve;
  const at = (parameter: number) => point(kernel.curvePointAtParam(edge, parameter));
  if (curve.kind === "line") return { kind: curve.kind, from: at(first), to: at(last) };
  if (curve.kind !== "circle") return undefined;
  const circle = { kind: curve.kind, centre: point(curve.center), axis: point(curve.axis), radius: curve.radius };
  return kernel.curveIsClosed(edge) ? circle : { ...circle, ends: [at(first), at((first + last) / 2), at(last)] };
}
