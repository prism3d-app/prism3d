import type { Mesh } from "@prism3d/shared/cad/result";
import type { Vector } from "@prism3d/shared/viewport";
import earcut, { deviation } from "earcut";
import type { ContourPoint } from "./contours";
import { sectionFrame, turn } from "./frame";
import { materialRegions } from "./regions";
import { sectionLoops } from "./slice";

// Refuse partial triangulations, including those Earcut returns without throwing.
const MAX_TRIANGULATION_AREA_ERROR = 0.000001;

function triangulate(points: readonly ContourPoint[], holes: readonly number[]) {
  const origin = points[0]?.flat;
  if (!origin) return undefined;
  const flat = points.flatMap(({ flat: [x, y] }) => [x - origin[0], y - origin[1]]);
  try {
    const indices = earcut(flat, holes);
    return indices.length && deviation(flat, holes, 2, indices) <= MAX_TRIANGULATION_AREA_ERROR ? indices : undefined;
  } catch {
    // A triangulator failure is not a reason to interrupt the viewport.
    return undefined;
  }
}

function appendTriangles(target: number[], base: number, points: readonly ContourPoint[], indices: readonly number[]) {
  const firstIndex = target.length;
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i] ?? -1;
    const b = indices[i + 1] ?? -1;
    const c = indices[i + 2] ?? -1;
    const first = points[a];
    const second = points[b];
    const third = points[c];
    if (!first || !second || !third) return false;
    const winding = turn(first.flat, second.flat, third.flat);
    if (winding > 0) target.push(base + a, base + b, base + c);
    if (winding < 0) target.push(base + a, base + c, base + b);
  }
  return target.length > firstIndex;
}

function outlineOf(loops: readonly (readonly ContourPoint[])[]) {
  const outline: number[] = [];
  for (const loop of loops) {
    let previous = loop.at(-1);
    if (!previous) continue;
    for (const point of loop) {
      outline.push(...previous.world, ...point.world);
      previous = point;
    }
  }
  return new Float32Array(outline);
}

/**
 * Cap the cut through a closed CAD mesh in world mm. The plane has a unit normal
 * and keeps dot(point, normal) <= offset, so cap triangles face +normal.
 * The outline is consecutive pairs of XYZ points, without triangulation edges.
 *
 * No cut, an unresolved contour (including an open cut beside a coplanar patch),
 * malformed coordinates or indices, and budget exhaustion all return undefined.
 * This validates the cut contours, not the entire mesh's topology.
 */
export function sectionCap(
  mesh: Mesh,
  plane: { readonly normal: Vector; readonly offset: number },
): { mesh: Mesh; outline: Float32Array } | undefined {
  const frame = sectionFrame(plane.normal, plane.offset);
  if (!frame) return undefined;
  const loops = sectionLoops(mesh, frame);
  if (!loops?.length) return undefined;
  const fill = fillOf(loops);
  return fill && { mesh: fill, outline: outlineOf(loops) };
}

function fillOf(loops: readonly (readonly ContourPoint[])[]): Mesh | undefined {
  const regions = materialRegions(loops);
  if (!regions) return undefined;

  const points: number[] = [];
  const triangles: number[] = [];
  for (const { outer, holes } of regions) {
    const corners = [...outer];
    const starts: number[] = [];
    for (const hole of holes) {
      starts.push(corners.length);
      corners.push(...hole);
    }
    const indices = triangulate(corners, starts);
    if (!indices || !appendTriangles(triangles, points.length / 3, corners, indices)) return undefined;
    for (const { world } of corners) points.push(...world);
  }
  return { points: new Float32Array(points), triangles: new Uint32Array(triangles) };
}
