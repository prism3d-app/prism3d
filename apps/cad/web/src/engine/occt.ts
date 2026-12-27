import {
  BooleanOp,
  type EvolutionData,
  type OcctError,
  OcctErrorCode,
  OcctKernel,
  type ShapeHandle,
  type Vec3,
} from "occt-wasm";
import { type FaceName, faceNameOf } from "../design/names";
import { type Body, type Curve, type Drawing, type Engine, EngineFailure, type Plane, type Profile } from "./engine";
import { followed, groups, type Named } from "./history";
import type { Point, Topology } from "./topology";

/** History is asked for by hash. The answers used here are by place, so two equal hashes do no harm. */
const HASHES = 2 ** 31 - 1;
const SAME = 1e-6;
const operations = { join: BooleanOp.Fuse, cut: BooleanOp.Cut, keep: BooleanOp.Common };

/** Each plane's right, up and own direction. */
const planes: Readonly<Record<Plane, readonly [Point, Point, Point]>> = {
  xy: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  xz: [
    [1, 0, 0],
    [0, 0, 1],
    [0, -1, 0],
  ],
  yz: [
    [0, 1, 0],
    [0, 0, 1],
    [1, 0, 0],
  ],
};

const vector = ([x, y, z]: Point): Vec3 => ({ x, y, z });
const point = ({ x, y, z }: Vec3): Point => [x, y, z];
const isOcct = (error: unknown): error is OcctError => error instanceof Error && error.name === "OcctError";

/** A place on the profile's plane, in space. */
function onPlane({ plane, offset }: Profile, [right, up]: readonly [number, number]): Vec3 {
  const [u, v, w] = planes[plane];
  const at = (axis: 0 | 1 | 2) => u[axis] * right + v[axis] * up + w[axis] * offset;
  return { x: at(0), y: at(1), z: at(2) };
}

const middleOf = (curve: Curve): readonly [number, number] =>
  curve.kind === "circle" ? curve.centre : [(curve.from[0] + curve.to[0]) / 2, (curve.from[1] + curve.to[1]) / 2];

/** One circle, or lines that each start where the one before ended. */
function isClosed(curves: readonly Curve[]) {
  if (curves.length === 1) return curves[0]?.kind === "circle";
  return curves.every((curve, at) => {
    const before = curves.at(at - 1);
    if (curve.kind !== "line" || before?.kind !== "line") return false;
    return Math.hypot(curve.from[0] - before.to[0], curve.from[1] - before.to[1]) < SAME;
  });
}

const distance = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** The solid modeling engine. It runs in the design's worker, because one step can take a second. */
export class OcctEngine implements Engine {
  readonly #kernel: OcctKernel;
  readonly #bodies = new Map<number, Named>();

  private constructor(kernel: OcctKernel) {
    this.#kernel = kernel;
  }

  static async start(wasm: URL | ArrayBuffer) {
    return new OcctEngine(await OcctKernel.init({ wasm }));
  }

  extrude(step: string, profile: Profile, length: number): Body {
    // The kernel would close the outline by itself and make a shape nobody drew. It never returns from a length of 0.
    if (!isClosed(profile.curves) || !(Math.abs(length) > SAME)) throw new EngineFailure("impossible");
    return this.#run((keep) => {
      const kernel = this.#kernel;
      const edges = profile.curves.map((curve) => keep(this.#edge(profile, curve)));
      const face = keep(kernel.makeFace(keep(kernel.makeWire(edges))));
      const [x, y, z] = planes[profile.plane][2];
      const hashes = kernel.subShapeHashes(face, "face", HASHES);
      const history = kernel.extrudeWithHistory(face, x * length, y * length, z * length, hashes, HASHES);
      const names: FaceName[][] = Array.from({ length: history.resultCounts[0] ?? 0 }, () => []);
      const items = kernel.getSubShapes(face, "edge").map((edge) => this.#itemOf(profile, keep(edge)));
      for (const place of history.firstShapeIndexed) names[place]?.push(faceNameOf(step, "start"));
      for (const place of history.lastShapeIndexed) names[place]?.push(faceNameOf(step, "end"));
      for (const { from, faces } of groups(history.edgeGeneratedIndexed)) {
        for (const place of faces) names[place]?.push(faceNameOf(step, "side", items[from]));
      }
      return this.#hold({ shape: history.result, names });
    });
  }

  combine(how: "join" | "cut" | "keep", body: Body, tool: Body): readonly Body[] {
    return this.#run((keep) => {
      const inputs = [this.#named(body), this.#named(tool)];
      const [first, second] = inputs.map(({ shape }) => shape) as [ShapeHandle, ShapeHandle];
      const inputFaceHashes = [first, second].flatMap((shape) => this.#kernel.subShapeHashes(shape, "face", HASHES));
      const options = { inputFaceHashes, hashUpperBound: HASHES };
      const history = this.#kernel.booleanOp(operations[how], [first], [second], options);
      const all = { shape: keep(history.result), names: followed(this.#kernel, inputs, history) };
      return this.#kernel.getSubShapes(all.shape, "solid").map((solid) => {
        const places = this.#kernel.subShapesIndexed(all.shape, solid, "face");
        return this.#hold({ shape: solid, names: places.map((place) => all.names[place] ?? []) });
      });
    });
  }

  round(step: string, body: Body, edges: readonly { item: string; edge: number }[], radius: number): Body {
    const input = this.#named(body);
    const picked = new Map<ShapeHandle, string>();
    return this.#run(
      (keep) => {
        const all = this.#kernel.getSubShapes(input.shape, "edge").map(keep);
        const places = this.#edgePlaces(input.shape);
        const items = new Map(edges.map(({ item, edge }) => [places[edge], item]));
        for (const [place, edge] of all.entries()) {
          const item = items.get(place);
          if (item !== undefined) picked.set(edge, item);
        }
        const hashes = this.#kernel.subShapeHashes(input.shape, "face", HASHES);
        const history = this.#kernel.filletWithHistory(input.shape, [...picked.keys()], radius, hashes, HASHES);
        return this.#hold({ shape: history.result, names: this.#roundedNames(step, input, history, items) });
      },
      (error) => (error.faultyEdges ?? []).flatMap((edge) => picked.get(edge) ?? []),
    );
  }

  topology(body: Body): Topology {
    return this.#run((keep) => {
      const kernel = this.#kernel;
      const { shape, names } = this.#named(body);
      const facesOfEdge = this.#holders(shape, "edge", "face");
      const facesOfVertex = this.#holders(shape, "vertex", "face");
      const edgesOfVertex = this.#holders(shape, "vertex", "edge");
      const edges = kernel.getSubShapes(shape, "edge").map(keep);
      const vertices = kernel.getSubShapes(shape, "vertex").map(keep);
      // The seam of a round wall ends at points where only two faces meet. Those are not corners.
      const corners = vertices.flatMap((vertex, at) => ((facesOfVertex[at]?.length ?? 0) > 2 ? [{ vertex, at }] : []));
      return {
        faces: kernel.getSubShapes(shape, "face").map((face, at) => ({
          names: names[at] ?? [],
          centre: point(kernel.getSurfaceCenterOfMass(keep(face))),
        })),
        edges: this.#edgePlaces(shape).map((place) => ({
          faces: facesOfEdge[place] ?? [],
          corners: corners.flatMap(({ at }, corner) => (edgesOfVertex[at]?.includes(place) ? [corner] : [])),
          centre: point(kernel.getLinearCenterOfMass(edges[place] as ShapeHandle)),
        })),
        corners: corners.map(({ vertex, at }) => ({
          faces: facesOfVertex[at] ?? [],
          centre: point(kernel.vertexPosition(vertex)),
        })),
      };
    });
  }

  draw(body: Body, tolerance: number): Drawing {
    return this.#run(() => {
      const mesh = this.#kernel.meshShape(this.#named(body).shape, { linearDeflection: tolerance });
      const places = [...(mesh.faceGroupsIndexed ?? [])];
      return {
        mesh: { points: mesh.positions, triangles: mesh.indices },
        faces: places.map((face, group) => ({
          face,
          // The kernel counts corners here, whatever its documentation says.
          first: (mesh.faceGroups?.[group * 3] ?? 0) / 3,
          count: (mesh.faceGroups?.[group * 3 + 1] ?? 0) / 3,
        })),
      };
    });
  }

  volume(body: Body) {
    return this.#kernel.getVolume(this.#named(body).shape);
  }

  centre(body: Body) {
    return point(this.#kernel.getCenterOfMass(this.#named(body).shape));
  }

  release(body: Body) {
    this.#kernel.release(this.#named(body).shape);
    this.#bodies.delete(body.handle);
  }

  /** Run a step, let go of what it only needed on the way, and say why when the shape cannot be made. */
  #run<T>(
    work: (keep: (shape: ShapeHandle) => ShapeHandle) => T,
    atFault: (error: OcctError) => string[] = () => [],
  ): T {
    const used: ShapeHandle[] = [];
    const keep = (shape: ShapeHandle) => {
      used.push(shape);
      return shape;
    };
    try {
      return work(keep);
    } catch (error) {
      if (!isOcct(error)) throw error;
      const reason = error.code === OcctErrorCode.OutOfMemory ? "memory" : "impossible";
      throw new EngineFailure(reason, atFault(error), { cause: error });
    } finally {
      for (const shape of used) this.#kernel.release(shape);
    }
  }

  #roundedNames(step: string, input: Named, history: EvolutionData, items: ReadonlyMap<number | undefined, string>) {
    const names = followed(this.#kernel, [input], history);
    for (const { from, faces } of groups(history.edgeGeneratedIndexed)) {
      const item = items.get(from);
      if (item !== undefined) for (const place of faces) names[place]?.push(faceNameOf(step, "round", item));
    }
    return names.map((face) => (face.length ? face : [faceNameOf(step, "blend")]));
  }

  #hold(named: Named): Body {
    if (!this.#kernel.isSolid(named.shape) || !this.#kernel.isValid(named.shape)) {
      this.#kernel.release(named.shape);
      throw new EngineFailure("impossible");
    }
    // A face without a name could never be found again, so it is a fault here and not in the design.
    if (named.names.some((names) => !names.length)) throw new Error("The engine lost track of a face");
    this.#bodies.set(named.shape, named);
    return { handle: named.shape };
  }

  #named({ handle }: Body) {
    const named = this.#bodies.get(handle);
    if (!named) throw new Error("The body was released or belongs to another engine");
    return named;
  }

  #edge(profile: Profile, curve: Curve) {
    if (curve.kind === "line")
      return this.#kernel.makeLineEdge(onPlane(profile, curve.from), onPlane(profile, curve.to));
    return this.#kernel.makeCircleEdge(onPlane(profile, curve.centre), vector(planes[profile.plane][2]), curve.radius);
  }

  /** Joining curves into an outline can copy them, so each is known again by its middle. */
  #itemOf(profile: Profile, edge: ShapeHandle) {
    const middle = this.#kernel.getLinearCenterOfMass(edge);
    const curve = profile.curves.find((other) => distance(onPlane(profile, middleOf(other)), middle) < SAME);
    if (!curve) throw new Error("The engine lost track of a curve");
    return curve.item;
  }

  #holders(shape: ShapeHandle, part: "vertex" | "edge", holder: "edge" | "face") {
    const { offsets, values } = this.#kernel.ancestorsIndexed(shape, part, holder);
    return Array.from({ length: offsets.length - 1 }, (_, at) => [...values.slice(offsets[at], offsets[at + 1])]);
  }

  /** Where the edges people can pick are in the kernel's list. The seam of a round wall touches only one face. */
  #edgePlaces(shape: ShapeHandle) {
    return this.#holders(shape, "edge", "face").flatMap((faces, place) => (faces.length === 2 ? [place] : []));
  }
}
