import { svg } from "lit";
import type { Curve } from "../../engine/engine";

/** A projected edge that is kept, a model edge on offer, the one the list has chosen, or an outline that is only a preview. */
export interface ProjectedCurve {
  readonly curve: Curve;
  readonly state: "linked" | "offered" | "chosen" | "preview";
}

function shape(curve: Curve) {
  if (curve.kind === "circle")
    return svg`<circle vector-effect="non-scaling-stroke" cx=${curve.centre[0]} cy=${-curve.centre[1]} r=${curve.radius} />`;
  const { from, to } = curve;
  if (curve.kind === "bezier") {
    const [[ax, ay], [bx, by]] = curve.handles;
    const path = `M ${from[0]} ${-from[1]} C ${ax} ${-ay} ${bx} ${-by} ${to[0]} ${-to[1]}`;
    return svg`<path vector-effect="non-scaling-stroke" d=${path} />`;
  }
  if (curve.kind !== "arc")
    return svg`<line vector-effect="non-scaling-stroke" x1=${from[0]} y1=${-from[1]} x2=${to[0]} y2=${-to[1]} />`;
  const { radius, sweep } = curve;
  // Flipping Y reverses angular orientation: a negative sketch sweep is clockwise on the sheet.
  const path = `M ${from[0]} ${-from[1]} A ${radius} ${radius} 0 ${Math.abs(sweep) > Math.PI ? 1 : 0} ${sweep < 0 ? 1 : 0} ${to[0]} ${-to[1]}`;
  return svg`<path vector-effect="non-scaling-stroke" d=${path} />`;
}

/** Model edges on the sheet. They are guides, so they are drawn apart from the outline. */
export function projectionLines(curves: readonly ProjectedCurve[] | undefined) {
  return curves?.map(
    ({ curve, state }) =>
      svg`<g class="cad-editor-sketch-projection" data-projection=${state} data-edge=${curve.item}>${shape(curve)}</g>`,
  );
}
