import { type OcctError, OcctErrorCode, type OcctKernel, type ShapeHandle, type Vec3 } from "occt-wasm";
import { EngineFailure, type MeasurePart, type Point, type Topology } from "./engine";
import type { Named } from "./history";

export type KeepShape = (shape: ShapeHandle) => ShapeHandle;

const isOcct = (error: unknown): error is OcctError => error instanceof Error && error.name === "OcctError";

/** Release temporary shapes even if a modeling step or a measurement fails. */
export function withShapes<T>(
  kernel: OcctKernel,
  work: (keep: KeepShape) => T,
  atFault: (error: OcctError) => string[] = () => [],
): T {
  const used: ShapeHandle[] = [];
  try {
    return work((shape) => {
      used.push(shape);
      return shape;
    });
  } catch (error) {
    if (!isOcct(error)) throw error;
    const reason = error.code === OcctErrorCode.OutOfMemory ? "memory" : "impossible";
    throw new EngineFailure(reason, atFault(error), { cause: error });
  } finally {
    for (const shape of used) kernel.release(shape);
  }
}

export const point = ({ x, y, z }: Vec3): Point => [x, y, z];

export function holders(kernel: OcctKernel, shape: ShapeHandle, part: "vertex" | "edge", holder: "edge" | "face") {
  const { offsets, values } = kernel.ancestorsIndexed(shape, part, holder);
  return Array.from({ length: offsets.length - 1 }, (_, at) => [...values.slice(offsets[at], offsets[at + 1])]);
}

/** Where the edges people can pick are in the kernel's list. The seam of a round wall touches only one face. */
export function edgePlaces(kernel: OcctKernel, shape: ShapeHandle) {
  return holders(kernel, shape, "edge", "face").flatMap((faces, place) => (faces.length === 2 ? [place] : []));
}

/** The seam of a round wall ends at points where only two faces meet. Those are not corners. */
function cornerPlaces(facesOfVertex: readonly (readonly number[])[]) {
  return facesOfVertex.flatMap((faces, place) => (faces.length > 2 ? [place] : []));
}

export function topologyOf(kernel: OcctKernel, { shape, names }: Named, keep: KeepShape): Topology {
  const facesOfEdge = holders(kernel, shape, "edge", "face");
  const facesOfVertex = holders(kernel, shape, "vertex", "face");
  const edgesOfVertex = holders(kernel, shape, "vertex", "edge");
  const edges = kernel.getSubShapes(shape, "edge").map(keep);
  const vertices = kernel.getSubShapes(shape, "vertex").map(keep);
  const corners = cornerPlaces(facesOfVertex);
  return {
    faces: kernel
      .getSubShapes(shape, "face")
      .map(keep)
      .map((face, at) => ({
        names: names[at] ?? [],
        centre: point(kernel.getSurfaceCenterOfMass(face)),
      })),
    edges: edgePlaces(kernel, shape).map((place) => ({
      faces: facesOfEdge[place] ?? [],
      corners: corners.flatMap((at, corner) => (edgesOfVertex[at]?.includes(place) ? [corner] : [])),
      // edgePlaces and getSubShapes use the same kernel ordering.
      centre: point(kernel.getLinearCenterOfMass(edges[place] as ShapeHandle)),
    })),
    corners: corners.map((at) => ({
      faces: facesOfVertex[at] ?? [],
      // cornerPlaces and getSubShapes use the same kernel ordering.
      centre: point(kernel.vertexPosition(vertices[at] as ShapeHandle)),
    })),
  };
}

export function pickedShape(kernel: OcctKernel, shape: ShapeHandle, { kind, index }: MeasurePart, keep: KeepShape) {
  if (!Number.isInteger(index) || index < 0) return undefined;
  if (kind === "face") return kernel.getSubShapes(shape, "face").map(keep)[index];
  if (kind === "edge") {
    const place = edgePlaces(kernel, shape)[index];
    return place === undefined ? undefined : kernel.getSubShapes(shape, "edge").map(keep)[place];
  }
  if (kind === "corner") {
    const place = cornerPlaces(holders(kernel, shape, "vertex", "face"))[index];
    return place === undefined ? undefined : kernel.getSubShapes(shape, "vertex").map(keep)[place];
  }
  return undefined;
}
