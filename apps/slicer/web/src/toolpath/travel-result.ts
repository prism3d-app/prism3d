import { type DrawLines, TOOLPATH_AXIS_MM, TOOLPATH_TRAVEL_SEGMENTS, type Travel, type TravelLines } from "./format";
import { layerEnd } from "./move-order";

function wholeBuffer(view: ArrayBufferView) {
  return view.buffer instanceof ArrayBuffer && view.byteLength === view.buffer.byteLength;
}

function pointsBuffer(value: unknown): value is TravelLines["points"] {
  return value instanceof Float32Array && wholeBuffer(value);
}

function ordinalsBuffer(value: unknown): value is TravelLines["before"] {
  return (
    value instanceof Uint32Array && wholeBuffer(value) && value.length > 0 && value.length <= TOOLPATH_TRAVEL_SEGMENTS
  );
}

function buffers(value: unknown): value is TravelLines {
  if (!value || typeof value !== "object" || !("points" in value) || !("before" in value)) return false;
  const { points, before } = value;
  return pointsBuffer(points) && ordinalsBuffer(before) && points.length === 6 * before.length;
}

function onLayer(points: Float32Array, move: number, height: number) {
  const i = 6 * move;
  return (
    points[i + 2] === height &&
    points[i + 5] === height &&
    (points[i] !== points[i + 3] || points[i + 1] !== points[i + 4])
  );
}

export function validTravel(value: unknown, heights: Float64Array, lines: readonly DrawLines[]): value is Travel {
  if (value === null || value === "omitted") return true;
  if (!buffers(value) || !value.points.every((axis) => Math.abs(axis) <= TOOLPATH_AXIS_MM)) return false;
  return orderedTravel(value, heights, lines);
}

function orderedTravel({ points, before }: TravelLines, heights: Float64Array, lines: readonly DrawLines[]) {
  let layer = 0;
  let start = 0;
  let end = layerEnd(lines, layer);
  let prior = 0;
  for (const [move, ordinal] of before.entries()) {
    while (ordinal > end && layer + 1 < heights.length) {
      start = end;
      end = layerEnd(lines, ++layer);
    }
    // No travel is associated with the first deposited move of the layer.
    if (ordinal < prior || ordinal <= start + 1 || ordinal > end) return false;
    if (!onLayer(points, move, Math.fround(heights[layer] ?? NaN))) return false;
    prior = ordinal;
  }
  return true;
}
