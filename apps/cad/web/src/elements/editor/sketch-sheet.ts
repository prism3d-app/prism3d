import { html, nothing, svg } from "lit";
import type { Plane } from "../../engine/engine";
import type { LineCurve } from "../../engine/profile";
import type { SketchShape } from "../../sketch/sketch";
import type { Corner } from "./sketch-input";

type Area = readonly [x: number, y: number, width: number, height: number];

export const planeAxes = { xy: ["X", "Y"], xz: ["X", "Z"], yz: ["Y", "Z"] } as const;
export const planes = ["xy", "xz", "yz"] as const;

/** Display coordinates use down for positive Y; sketch coordinates use up. */
export function sheetArea(shape?: SketchShape): Area {
  if (!shape) return [-60, -50, 120, 100];
  const { x, y } = shape;
  if (shape.shape === "line") {
    const ends = shape.curves.flatMap(({ from, to }) => [from, to]);
    const left = Math.min(x, ...ends.map(([u]) => u));
    const right = Math.max(x, ...ends.map(([u]) => u));
    const bottom = Math.min(y, ...ends.map(([, v]) => v));
    const top = Math.max(y, ...ends.map(([, v]) => v));
    const span = Math.max(right - left, top - bottom, 1) * 1.35;
    return [(left + right - span) / 2, -(bottom + top + span) / 2, span, span];
  }
  const [cx, cy, size] =
    shape.shape === "circle"
      ? [x, y, shape.diameter]
      : [x + shape.width / 2, y + shape.height / 2, Math.max(shape.width, shape.height)];
  const span = Math.max(size, 1) * 1.35;
  return [cx - span / 2, -cy - span / 2, span, span];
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

interface Sheet {
  readonly area: Area;
  readonly plane: Plane;
  readonly shape: SketchShape | undefined;
  readonly face?: boolean | undefined;
  readonly guide?: string | undefined;
  readonly corner: Corner | undefined;
  readonly pending: boolean;
  readonly sizeOnRelease: boolean;
  readonly previewLine?: LineCurve | undefined;
  readonly close?: (() => void) | undefined;
  readonly keyboard?: ((event: KeyboardEvent) => void) | undefined;
  readonly click: (point: Corner) => void;
  readonly move: (point: Corner | undefined) => void;
}

/** A flat workspace; pointer positions and the numeric fields use the same coordinates. */
export function sketchSheet(sheet: Sheet) {
  const { area, plane, face, keyboard, sizeOnRelease } = sheet;
  const [across, up] = face ? ["U", "V"] : planeAxes[plane];
  const { pick, capture, release, hover, leave } = sheetPointer(sheet);
  return html`
    <svg class="cad-editor-sketch-sheet" role=${keyboard ? "application" : "img"} aria-label=${`${face ? "Face" : plane.toUpperCase()} sketch canvas`}
      tabindex=${keyboard ? "0" : nothing} @keydown=${keyboard ?? nothing}
      aria-describedby=${keyboard ? "cad-line-hint" : nothing}
      viewBox=${area.join(" ")} @click=${sizeOnRelease ? nothing : pick} @pointerdown=${capture}
      @pointerup=${release} @pointermove=${hover} @pointerleave=${leave}>
      ${grid(area)}
      ${drawing(sheet)}
    </svg>
    <p class="cad-editor-sketch-axes-key">Across: ${across} · Up: ${up}</p>`;
}

function sheetPointer({ area, sizeOnRelease, click, move }: Sheet) {
  const from = ({ currentTarget, clientX, clientY }: MouseEvent) =>
    currentTarget instanceof Element
      ? pointOnSheet(currentTarget.getBoundingClientRect(), area, clientX, clientY)
      : undefined;
  const pick = (event: MouseEvent) => {
    const point = from(event);
    if (point) click(point);
  };
  const primaryRelease = ({ isPrimary, button }: PointerEvent) => sizeOnRelease && isPrimary && button === 0;
  return {
    pick,
    capture(event: PointerEvent) {
      if (primaryRelease(event) && event.currentTarget instanceof Element)
        event.currentTarget.setPointerCapture(event.pointerId);
    },
    release(event: PointerEvent) {
      if (primaryRelease(event)) pick(event);
    },
    hover: (event: PointerEvent) => move(from(event)),
    leave: () => move(undefined),
  };
}

function grid([x, y, width, height]: Area) {
  const spacing = 10 ** Math.floor(Math.log10(width / 8));
  return svg`
      <defs>
        <pattern id="cad-sketch-grid" width=${spacing} height=${spacing} patternUnits="userSpaceOnUse">
          <path class="cad-editor-sketch-grid" d=${`M ${spacing} 0 H 0 V ${spacing}`} />
        </pattern>
      </defs>
      <rect x=${x} y=${y} width=${width} height=${height} fill="url(#cad-sketch-grid)" />
      <path class="cad-editor-sketch-axes" d=${`M ${x} 0 H ${x + width} M 0 ${y} V ${y + height}`} />
      <circle class="cad-editor-sketch-origin" cx="0" cy="0" r=${width / 200} />`;
}

function drawing({ area: [, , width], shape, guide, corner, pending, previewLine, close }: Sheet) {
  return svg`
    ${guide ? svg`<path class="cad-editor-sketch-face-outline" aria-hidden="true" d=${guide} />` : nothing}
    ${shape ? outline(shape, pending, width / 160) : nothing}
    ${previewLine ? drawLine(previewLine, true) : nothing}
    ${startMarker(close, shape, width / 70)}
      ${
        corner && shape?.shape !== "circle"
          ? svg`<circle class="cad-editor-sketch-corner" cx=${corner[0]} cy=${-corner[1]} r=${width / 160} />`
          : nothing
      }`;
}

function startMarker(close: Sheet["close"], shape: Sheet["shape"], radius: number) {
  if (!close || shape?.shape !== "line") return nothing;
  return svg`<circle class="cad-editor-line-start" aria-hidden="true" cx=${shape.x} cy=${-shape.y} r=${radius}
    @click=${(event: MouseEvent) => {
      event.stopPropagation();
      close();
    }} />`;
}

function drawLine({ item, from, to }: LineCurve, pending = false) {
  return svg`<line class="cad-editor-sketch-outline" ?data-preview=${pending} data-segment=${pending ? nothing : item}
    x1=${from[0]} y1=${-from[1]} x2=${to[0]} y2=${-to[1]} />`;
}

function outline(shape: SketchShape, pending: boolean, marker: number) {
  if (shape.shape === "line") return shape.curves.map((line) => drawLine(line));
  const { x, y } = shape;
  if (shape.shape === "circle") {
    const r = shape.diameter / 2;
    return svg`
      <circle class="cad-editor-sketch-outline" ?data-preview=${pending} cx=${x} cy=${-y} r=${r} />
      <path class="cad-editor-sketch-axes" stroke-dasharray="4 4" d=${`M ${x - r} ${-y} H ${x + r}`} />
      <circle class="cad-editor-sketch-corner" cx=${x} cy=${-y} r=${marker} />`;
  }
  return svg`<rect class="cad-editor-sketch-outline" ?data-preview=${pending} x=${x}
    y=${-y - shape.height} width=${shape.width} height=${shape.height} />`;
}
