import { html, nothing, svg } from "lit";
import { pointOnArc } from "../../engine/arc";
import { controlPoints } from "../../engine/bezier";
import type { ArcCurve, BezierCurve, Plane } from "../../engine/engine";
import type { LineCurve } from "../../engine/profile";
import type { SketchShape } from "../../sketch/sketch";
import { constructionLines } from "./construction-lines";
import { type ProjectedCurve, projectionLines } from "./projection-lines";
import type { Corner } from "./sketch-input";
import { stopMarks } from "./trim-marks";

type Area = readonly [x: number, y: number, width: number, height: number];
export type Segment = LineCurve | ArcCurve | BezierCurve;

const TURN = 2 * Math.PI;

export const planeAxes = { xy: ["X", "Y"], xz: ["X", "Z"], yz: ["Y", "Z"] } as const;
export const planes = ["xy", "xz", "yz"] as const;

function segmentExtents(curve: Segment): readonly Corner[] {
  const { from, to } = curve;
  if (curve.kind === "line") return [from, to];
  // The control points bound the curve, and they are shown while it is edited.
  if (curve.kind === "bezier") return controlPoints(curve);
  const points = [from, to];
  // The endpoints alone miss extrema of the swept part of the circle.
  for (let quarter = 0; quarter < 4; quarter++) {
    const offset = ((quarter * (Math.PI / 2) - curve.start) * Math.sign(curve.sweep)) % TURN;
    const travelled = offset < 0 ? offset + TURN : offset;
    if (travelled < Math.abs(curve.sweep)) points.push(pointOnArc(curve, travelled / Math.abs(curve.sweep)));
  }
  return points;
}

/** Display coordinates use down for positive Y; sketch coordinates use up. */
export function sheetArea(shape?: SketchShape): Area {
  if (!shape) return [-60, -50, 120, 100];
  const { x, y } = shape;
  if ("curves" in shape) {
    const points = [...shape.curves, ...(shape.construction ?? [])].flatMap(segmentExtents);
    const [u0, v0] = shape.curves[0]?.from ?? [x, y];
    const left = Math.min(u0, ...points.map(([u]) => u));
    const right = Math.max(u0, ...points.map(([u]) => u));
    const bottom = Math.min(v0, ...points.map(([, v]) => v));
    const top = Math.max(v0, ...points.map(([, v]) => v));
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

function sheetPosition(
  { left, top, width, height }: Pick<DOMRect, "left" | "top" | "width" | "height">,
  [x, y, w, h]: Area,
  clientX: number,
  clientY: number,
): { readonly point: Corner; readonly scale: number } | undefined {
  const scale = Math.min(width / w, height / h);
  if (!(scale > 0)) return undefined;
  const u = (clientX - left - (width - w * scale) / 2) / scale;
  const v = (clientY - top - (height - h * scale) / 2) / scale;
  if (u < 0 || u > w || v < 0 || v > h) return undefined;
  return { point: [x + u, -(y + v)], scale };
}

export function pointOnSheet(
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  area: Area,
  x: number,
  y: number,
) {
  return sheetPosition(rect, area, x, y)?.point;
}

interface Sheet {
  readonly area: Area;
  readonly plane: Plane;
  readonly shape: SketchShape | undefined;
  readonly face?: boolean | undefined;
  /** A moved or tilted base plane has its own two axes, like a face. */
  readonly moved?: boolean | undefined;
  readonly guide?: string | undefined;
  readonly corner: Corner | undefined;
  readonly pending: boolean;
  readonly sizeOnRelease: boolean;
  /** Guides drawn with the sketch, which are not in its outline. Without these, the shape's own are drawn. */
  readonly construction?: readonly LineCurve[] | undefined;
  readonly constructionPreview?: LineCurve | undefined;
  /** Model edges on the sketch plane. They are not in the outline either. */
  readonly projected?: readonly ProjectedCurve[] | undefined;
  readonly previewLine?: Segment | undefined;
  /** Places where an end of the chain can stop. */
  readonly marks?: Parameters<typeof stopMarks>[0];
  readonly handles?: BezierCurve | undefined;
  readonly pendingSegment?: string | undefined;
  readonly joints?: readonly { readonly after: string; readonly point: Corner }[] | undefined;
  readonly selectedJoint?: string | undefined;
  readonly close?: (() => void) | undefined;
  readonly keyboard?: ((event: KeyboardEvent) => void) | undefined;
  readonly click: (point: Corner, pixelsPerMm: number) => void;
  readonly move: (point: Corner | undefined) => void;
}

/** A flat workspace; pointer positions and the numeric fields use the same coordinates. */
export function sketchSheet(sheet: Sheet) {
  const { area, plane, face, moved, keyboard, sizeOnRelease } = sheet;
  const [across, up] = face || moved ? ["U", "V"] : planeAxes[plane];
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
      ? sheetPosition(currentTarget.getBoundingClientRect(), area, clientX, clientY)
      : undefined;
  const pick = (event: MouseEvent) => {
    const position = from(event);
    if (position) click(position.point, position.scale);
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
    hover: (event: PointerEvent) => move(from(event)?.point),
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

function drawing({ area: [, , width], shape, guide, corner, pending, previewLine, close, handles, ...round }: Sheet) {
  return svg`
    ${guide ? svg`<path class="cad-editor-sketch-face-outline" aria-hidden="true" d=${guide} />` : nothing}
    ${constructionLines(round.construction ?? shape?.construction, round.constructionPreview)}
    ${projectionLines(round.projected)}
    ${shape ? outline(shape, pending, width / 160, round.pendingSegment) : nothing}
    ${previewLine ? drawSegment(previewLine, true) : nothing}
    ${handles ? handleLines(handles, width / 160) : nothing}
    ${startMarker(close, shape, width / 70)}
    ${stopMarks(round.marks, width / 105)}
    ${jointMarkers(round, width / 105)}
      ${
        corner && shape?.shape !== "circle"
          ? svg`<circle class="cad-editor-sketch-corner" cx=${corner[0]} cy=${-corner[1]} r=${width / 160} />`
          : nothing
      }`;
}

function handleLines({ from, handles, to }: BezierCurve, radius: number) {
  return [from, to].map((end, at) => {
    const [x, y] = handles[at] ?? end;
    return svg`<path class="cad-editor-sketch-axes" data-handle=${at + 1} stroke-dasharray="4 4"
        d=${`M ${end[0]} ${-end[1]} L ${x} ${-y}`} />
      <circle class="cad-editor-sketch-corner" cx=${x} cy=${-y} r=${radius} />`;
  });
}

function jointMarkers({ joints, selectedJoint }: Pick<Sheet, "joints" | "selectedJoint">, radius: number) {
  return joints?.map(
    ({ after, point: [x, y] }) => svg`<circle class="cad-editor-line-start" aria-hidden="true"
    data-round-corner=${after} cx=${x} cy=${-y} r=${selectedJoint === after ? 1.45 * radius : radius} />`,
  );
}

function startMarker(close: Sheet["close"], shape: Sheet["shape"], radius: number) {
  if (!close || (shape?.shape !== "line" && shape?.shape !== "path")) return nothing;
  const start = shape.curves[0]?.from;
  if (!start) return nothing;
  return svg`<circle class="cad-editor-line-start" aria-hidden="true" cx=${start[0]} cy=${-start[1]} r=${radius}
    @click=${(event: MouseEvent) => {
      event.stopPropagation();
      close();
    }} />`;
}

function drawSegment(curve: Segment, pending = false) {
  const { item, from, to } = curve;
  const segment = pending ? nothing : item;
  if (curve.kind === "bezier") {
    const [first, second] = curve.handles;
    const path = `M ${from[0]} ${-from[1]} C ${first[0]} ${-first[1]} ${second[0]} ${-second[1]} ${to[0]} ${-to[1]}`;
    return svg`<path class="cad-editor-sketch-outline" fill-opacity="0" ?data-preview=${pending}
      data-segment=${segment} d=${path} />`;
  }
  if (curve.kind === "arc") {
    const { radius, sweep } = curve;
    const large = Math.abs(sweep) > Math.PI ? 1 : 0;
    // Flipping Y reverses angular orientation: a negative sketch sweep is clockwise on the sheet.
    const clockwise = sweep < 0 ? 1 : 0;
    const path = `M ${from[0]} ${-from[1]} A ${radius} ${radius} 0 ${large} ${clockwise} ${to[0]} ${-to[1]}`;
    return svg`<path class="cad-editor-sketch-outline" fill-opacity="0" ?data-preview=${pending}
      data-segment=${segment} d=${path} />`;
  }
  return svg`<line class="cad-editor-sketch-outline" ?data-preview=${pending} data-segment=${segment}
    x1=${from[0]} y1=${-from[1]} x2=${to[0]} y2=${-to[1]} />`;
}

function outline(shape: SketchShape, pending: boolean, marker: number, pendingSegment: string | undefined) {
  if ("curves" in shape)
    return shape.curves.map((curve) => drawSegment(curve, pending || curve.item === pendingSegment));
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
