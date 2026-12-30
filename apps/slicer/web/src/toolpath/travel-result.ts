import { type DrawLines, TOOLPATH_AXIS_MM, TOOLPATH_TRAVEL_SEGMENTS, type TravelLines } from "./format";
import { layerEnd } from "./move-order";

function buffers(value: unknown): value is TravelLines {
  if (!value || typeof value !== "object" || !("points" in value) || !("before" in value)) return false;
  const { points, before } = value;
  if (!(points instanceof Float32Array) || !(before instanceof Uint32Array)) return false;
  if (!(points.buffer instanceof ArrayBuffer) || !(before.buffer instanceof ArrayBuffer)) return false;
  if (points.byteLength !== points.buffer.byteLength || before.byteLength !== before.buffer.byteLength) return false;
  return before.length > 0 && before.length <= TOOLPATH_TRAVEL_SEGMENTS && points.length === 6 * before.length;
}

function onLayer(points: Float32Array, move: number, height: number) {
  const i = 6 * move;
  return (
    points[i + 2] === height &&
    points[i + 5] === height &&
    (points[i] !== points[i + 3] || points[i + 1] !== points[i + 4])
  );
}

export function validTravel(
  value: unknown,
  heights: Float64Array,
  lines: readonly DrawLines[],
): value is TravelLines | null {
  if (value === null) return true;
  if (!buffers(value) || !value.points.every((axis) => Math.abs(axis) <= TOOLPATH_AXIS_MM)) return false;
  let layer = 0;
  let start = 0;
  let end = layerEnd(lines, layer);
  let prior = 0;
  for (const [move, ordinal] of value.before.entries()) {
    while (ordinal > end && layer + 1 < heights.length) {
      start = end;
      end = layerEnd(lines, ++layer);
    }
    // No travel is associated with the first deposited move of the layer.
    if (ordinal < prior || ordinal <= start + 1 || ordinal > end) return false;
    if (!onLayer(value.points, move, Math.fround(heights[layer] ?? NaN))) return false;
    prior = ordinal;
  }
  return true;
}
