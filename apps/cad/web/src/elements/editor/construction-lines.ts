import { nothing, svg } from "lit";
import type { LineCurve } from "../../engine/profile";

/** Dash-dot, the drafting convention for a line that is not an edge. */
export function constructionLines(lines: readonly LineCurve[] | undefined, preview?: LineCurve) {
  const draw = ({ item, from, to }: LineCurve, pending: boolean) =>
    svg`<line class="cad-editor-sketch-axes" stroke-dasharray="8 3 2 3" ?data-preview=${pending}
      data-construction=${pending ? nothing : item} x1=${from[0]} y1=${-from[1]} x2=${to[0]} y2=${-to[1]} />`;
  return svg`${lines?.map((line) => draw(line, false))}${preview ? draw(preview, true) : nothing}`;
}
