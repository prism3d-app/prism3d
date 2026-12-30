import { nothing, svg } from "lit";
import type { SketchShape } from "../../sketch/sketch";
import { sizeIn } from "./sketch-input";
import type { Sheet } from "./sketch-sheet";

type Rectangle = Extract<SketchShape, { shape: "rectangle" }>;

function corners({ x, y, width, height }: Rectangle, radius: number, anchored: boolean) {
  const right = x + width;
  const top = -y - height;
  return svg`
    <circle class="cad-editor-sketch-corner" cx=${x} cy=${-y} r=${anchored ? radius * 1.5 : radius} />
    <circle class="cad-editor-sketch-corner" cx=${right} cy=${-y} r=${radius} />
    <circle class="cad-editor-sketch-corner" cx=${right} cy=${top} r=${radius} />
    <circle class="cad-editor-sketch-corner" cx=${x} cy=${top} r=${radius} />`;
}

/** Measure the original extents, even when a corner has been trimmed to an arc. */
export function rectangleDimensions({ shape, rectangle, area: [left, , span, rise] }: Sheet) {
  if (!rectangle || shape?.shape !== "rectangle") return nothing;
  const { units, label, anchored } = rectangle;
  const { x, y, width, height } = shape;
  const top = -y - height;
  const right = x + width;
  const font = Math.min(span, rise) / 48;
  const above = top - 1.75 * font;
  const beside = right + 1.75 * font;
  const dimensionLines = `M ${x} ${top} V ${above} H ${right} V ${top} H ${beside} V ${-y} H ${right}`;
  const value = sizeIn(height, units);
  // Fit leaves a narrow right margin. Run longer values along the line instead of clipping them.
  const rotate = beside + (0.5 + 0.75 * value.length) * font > left + span;
  const textX = beside + (rotate ? 1 : 0.5) * font;
  const textY = top + height / 2;
  return svg`
    <g class="cad-editor-sketch-dimensions" font-size=${font} fill="currentColor" dominant-baseline="middle" pointer-events="none">
      <path class="cad-editor-sketch-dimension-line" data-dimension-lines d=${dimensionLines}
        fill="none" stroke="currentColor" vector-effect="non-scaling-stroke" />
      ${"curves" in shape ? nothing : corners(shape, font / 3, anchored)}
      <text class="cad-editor-sketch-dimension" data-dimension="width"
        x=${x + width / 2} y=${above - font} text-anchor="middle">${sizeIn(width, units)}</text>
      <text class="cad-editor-sketch-dimension" data-dimension="height" x=${textX} y=${textY}
        text-anchor=${rotate ? "middle" : "start"}
        transform=${rotate ? `rotate(-90 ${textX} ${textY})` : nothing}>${value}</text>
      ${
        label
          ? svg`<text class="cad-editor-sketch-state" data-rectangle-state x=${x + font} y=${-y + 1.75 * font}>${label}</text>`
          : nothing
      }
    </g>`;
}
