import { html, nothing, svg } from "lit";
import type { Units } from "../../design/design";
import { unit } from "../../design/formula/quantity";
import type { Plane } from "../../engine/engine";
import type { RectangleInput, readRectangle } from "../../sketch/rectangle";

export type Corner = readonly [x: number, y: number];
export type Rectangle = NonNullable<ReturnType<typeof readRectangle>>;
type Area = readonly [x: number, y: number, width: number, height: number];

export const planeAxes = { xy: ["X", "Y"], xz: ["X", "Z"], yz: ["Y", "Z"] } as const;
export const planes = ["xy", "xz", "yz"] as const;

/** Display coordinates use down for positive Y; sketch coordinates use up. */
export function sheetArea(rectangle?: Rectangle): Area {
  if (!rectangle) return [-60, -50, 120, 100];
  const { x, y, width, height } = rectangle;
  const span = Math.max(width, height, 1) * 1.35;
  return [x + (width - span) / 2, -y - (height + span) / 2, span, span];
}

export function pointOnSheet(
  { left, top, width, height }: Pick<DOMRect, "left" | "top" | "width" | "height">,
  [x, y, w, h]: Area,
  clientX: number,
  clientY: number,
): Corner | undefined {
  const scale = Math.min(width / w, height / h);
  if (!(scale > 0)) return undefined;
  const u = (clientX - left - (width - w * scale) / 2) / scale;
  const v = (clientY - top - (height - h * scale) / 2) / scale;
  if (u < 0 || u > w || v < 0 || v > h) return undefined;
  return [x + u, -(y + v)];
}

function sizeIn(mm: number, units: Units) {
  return `${Number((mm / (unit(units)?.value ?? 1)).toFixed(4))} ${units}`;
}

/** Associate the rectangle with its lower-left corner, whichever order the person clicked. */
export function byCorners(plane: Plane, [ax, ay]: Corner, [bx, by]: Corner, units: Units): RectangleInput {
  return {
    plane,
    x: sizeIn(Math.min(ax, bx), units),
    y: sizeIn(Math.min(ay, by), units),
    width: sizeIn(Math.abs(bx - ax), units),
    height: sizeIn(Math.abs(by - ay), units),
  };
}

export function atCorner(input: RectangleInput, [x, y]: Corner, units: Units): RectangleInput {
  return { ...input, x: sizeIn(x, units), y: sizeIn(y, units), width: "", height: "" };
}

interface Sheet {
  readonly area: Area;
  readonly plane: Plane;
  readonly rectangle: Rectangle | undefined;
  readonly corner: Corner | undefined;
  readonly pending: boolean;
  readonly click: (point: Corner) => void;
  readonly move: (point: Corner | undefined) => void;
}

/** A flat workspace; pointer positions and the numeric fields use the same coordinates. */
export function sketchSheet({ area, plane, rectangle, corner, pending, click, move }: Sheet) {
  const [x, y, width, height] = area;
  const spacing = 10 ** Math.floor(Math.log10(width / 8));
  const [across, up] = planeAxes[plane];
  const from = ({ currentTarget, clientX, clientY }: MouseEvent) =>
    pointOnSheet((currentTarget as Element).getBoundingClientRect(), area, clientX, clientY);
  const pick = (event: MouseEvent) => {
    const point = from(event);
    if (point) click(point);
  };
  return html`
    <svg class="cad-editor-sketch-sheet" role="img" aria-label=${`${plane.toUpperCase()} sketch canvas`}
      viewBox=${area.join(" ")} @click=${pick} @pointermove=${(event: PointerEvent) => move(from(event))}
      @pointerleave=${() => move(undefined)}>
      <defs>
        <pattern id="cad-sketch-grid" width=${spacing} height=${spacing} patternUnits="userSpaceOnUse">
          <path class="cad-editor-sketch-grid" d=${`M ${spacing} 0 H 0 V ${spacing}`} />
        </pattern>
      </defs>
      <rect x=${x} y=${y} width=${width} height=${height} fill="url(#cad-sketch-grid)" />
      <path class="cad-editor-sketch-axes" d=${`M ${x} 0 H ${x + width} M 0 ${y} V ${y + height}`} />
      <circle class="cad-editor-sketch-origin" cx="0" cy="0" r=${width / 200} />
      ${
        rectangle
          ? svg`<rect class="cad-editor-sketch-outline" ?data-preview=${pending}
              x=${rectangle.x} y=${-rectangle.y - rectangle.height}
              width=${rectangle.width} height=${rectangle.height} />`
          : nothing
      }
      ${corner ? svg`<circle class="cad-editor-sketch-corner" cx=${corner[0]} cy=${-corner[1]} r=${width / 160} />` : nothing}
    </svg>
    <p class="cad-editor-sketch-axes-key">Across: ${across} · Up: ${up}</p>`;
}
