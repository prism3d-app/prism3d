import { drawShape, type StepExchange, startKernel } from "@prism3d/shared/cad/kernel";
import { BooleanOp, type OcctError, type OcctKernel, type ShapeHandle } from "occt-wasm";
import { edgeCurveOf } from "./edge-curve";
import {
  type Body,
  type BodyDrawing,
  type EdgeCurve,
  type Engine,
  EngineFailure,
  type FlatFace,
  type MeasurePart,
  type Point,
  type Profile,
  type Topology,
} from "./engine";
import { meshOf, stepOf } from "./export";
import { extruded } from "./extrusion";
import { followed, type Named, ownSolids, roundedNames } from "./history";
import { formOf, linesOf, smoothEdges } from "./look";
import { angleBetween, boundsOf, measured, radiusOf, sizeOf } from "./measure";
import { edgePlaces, holders, type KeepShape, pickedShape, point, topologyOf, withShapes } from "./parts";
import { PreparedStep } from "./prepared-step";
import { namedStepSolids } from "./step-names";

/** History is asked for by hash. The answers used here are by place, so two equal hashes do no harm. */
const HASHES = 2 ** 31 - 1;
const operations = { join: BooleanOp.Fuse, cut: BooleanOp.Cut, keep: BooleanOp.Common };

/** The solid modeling engine. It runs in the design's worker, because one step can take a second. */
export class OcctEngine implements Engine {
  readonly #kernel: OcctKernel;
  // Separate kernels can issue the same numeric handle.
  readonly #bodies = new Map<Body, Named>();
  readonly #prepared: PreparedStep;

  private constructor(kernel: OcctKernel) {
    this.#kernel = kernel;
    this.#prepared = new PreparedStep(kernel);
  }

  static async start(wasm: URL | ArrayBuffer) {
    return new OcctEngine(await startKernel(wasm));
  }

  inspectStep(exchange: StepExchange) {
    return this.#prepared.inspect(exchange);
  }

  importStep(step: string, source: Uint8Array) {
    const read = this.#prepared.take(source);
    if (read.status !== "ready") return read;
    const bodies = namedStepSolids(this.#kernel, step, read.solids).map((solid) => this.#own(solid));
    return { status: read.status, bodies };
  }

  extrude(step: string, profile: Profile, length: number): Body {
    return this.#run((keep) => this.#hold(extruded(this.#kernel, keep, HASHES, step, profile, length)));
  }

  combine(how: "join" | "cut" | "keep", body: Body, tool: Body): readonly Body[] {
    return this.#run((keep) => {
      const inputs = [this.#named(body), this.#named(tool)];
      const [first, second] = inputs.map(({ shape }) => shape) as [ShapeHandle, ShapeHandle];
      const inputFaceHashes = [first, second].flatMap((shape) => this.#kernel.subShapeHashes(shape, "face", HASHES));
      const options = { inputFaceHashes, hashUpperBound: HASHES };
      const history = this.#kernel.booleanOp(operations[how], [first], [second], options);
      const all = { shape: keep(history.result), names: followed(this.#kernel, inputs, history) };
      const allowsUnnamed = inputs.some((input) => input.allowsUnnamed);
      return ownSolids(
        this.#kernel,
        { ...all, allowsUnnamed },
        (named) => this.#hold(named),
        (solid) => this.release(solid),
      );
    });
  }

  round(step: string, body: Body, edges: readonly { item: string; edge: number }[], radius: number): Body {
    const input = this.#named(body);
    const picked = new Map<ShapeHandle, string>();
    return this.#run(
      (keep) => {
        const all = this.#kernel.getSubShapes(input.shape, "edge").map(keep);
        const places = edgePlaces(this.#kernel, input.shape);
        const items = new Map(edges.map(({ item, edge }) => [places[edge], item]));
        for (const [place, edge] of all.entries()) {
          const item = items.get(place);
          if (item !== undefined) picked.set(edge, item);
        }
        const hashes = this.#kernel.subShapeHashes(input.shape, "face", HASHES);
        const history = this.#kernel.filletWithHistory(input.shape, [...picked.keys()], radius, hashes, HASHES);
        return this.#hold({
          shape: history.result,
          names: roundedNames(this.#kernel, step, input, history, items),
          allowsUnnamed: input.allowsUnnamed,
        });
      },
      (error) => (error.faultyEdges ?? []).flatMap((edge) => picked.get(edge) ?? []),
    );
  }

  topology(body: Body): Topology {
    return this.#run((keep) => topologyOf(this.#kernel, this.#named(body), keep));
  }

  draw(body: Body, tolerance: number): BodyDrawing {
    return this.#run((keep) => {
      const kernel = this.#kernel;
      const { shape } = this.#named(body);
      const places = edgePlaces(kernel, shape);
      const edges = kernel.getSubShapes(shape, "edge").map(keep);
      // The lines are read from the triangles, so those come first.
      const drawing = drawShape(kernel, shape, tolerance);
      return {
        ...drawing,
        lines: {
          ...linesOf(kernel, shape, places),
          smooth: smoothEdges(kernel, holders(kernel, shape, "vertex", "edge"), edges, places),
          curves: places.map((place) => edgeCurveOf(kernel, edges[place] as ShapeHandle)),
        },
        forms: kernel.getSubShapes(shape, "face").map((face) => formOf(kernel, keep(face))),
      };
    });
  }

  flatFace(body: Body, index: number): FlatFace | undefined {
    return this.#run((keep) => {
      const face = this.#part({ body, kind: "face", index }, keep);
      const kernel = this.#kernel;
      // Avoid copying the data of a potentially large nonplanar surface.
      if (face === undefined || kernel.surfaceType(face) !== "plane") return undefined;
      const surface = kernel.surfaceData(face);
      if (surface.kind !== "plane") return undefined;
      // The normal is constant on a plane, even outside the face's trim. surfaceData's normal ignores orientation.
      return { point: point(surface.location), normal: point(kernel.surfaceNormal(face, 0, 0)) };
    });
  }

  edgeCurve(body: Body, edge: number): EdgeCurve | undefined {
    return this.#run((keep) => {
      const shape = this.#part({ body, kind: "edge", index: edge }, keep);
      return shape === undefined ? undefined : edgeCurveOf(this.#kernel, shape);
    });
  }

  edgeLength(body: Body, edge: number): number | undefined {
    return this.#measure((keep) => {
      const shape = this.#part({ body, kind: "edge", index: edge }, keep);
      return shape === undefined ? undefined : this.#kernel.curveLength(shape);
    });
  }

  shortestDistance(first: MeasurePart, second: MeasurePart): number | undefined {
    return this.#measure((keep) => {
      const a = this.#part(first, keep);
      if (a === undefined) return undefined;
      const b = this.#part(second, keep);
      return b === undefined ? undefined : this.#kernel.distanceBetween(a, b);
    });
  }

  bodySize(body: Body): Point | undefined {
    const named = this.#bodies.get(body);
    return named === undefined ? undefined : this.#measure(() => sizeOf(this.#kernel, named.shape));
  }

  bounds(body: Body) {
    return this.#run(() => boundsOf(this.#kernel, this.#named(body).shape));
  }

  faceArea(part: MeasurePart): number | undefined {
    if (part.kind !== "face") return undefined;
    return this.#measure((keep) => {
      const shape = this.#part(part, keep);
      return shape === undefined ? undefined : this.#kernel.getSurfaceArea(shape);
    });
  }

  radius(part: MeasurePart): number | undefined {
    if (part.kind === "corner") return undefined;
    return this.#measure((keep) => {
      const shape = this.#part(part, keep);
      return shape === undefined ? undefined : radiusOf(this.#kernel, shape, part.kind);
    });
  }

  angle(first: MeasurePart, second: MeasurePart): number | undefined {
    if (first.kind !== second.kind || first.kind === "corner") return undefined;
    return this.#measure((keep) => {
      const a = this.#part(first, keep);
      const b = this.#part(second, keep);
      return a === undefined || b === undefined ? undefined : angleBetween(this.#kernel, a, b, first.kind);
    });
  }

  volume(body: Body) {
    return this.#kernel.getVolume(this.#named(body).shape);
  }

  centre(body: Body) {
    return point(this.#kernel.getCenterOfMass(this.#named(body).shape));
  }

  mesh: Engine["mesh"] = (body, detail) => meshOf(this.#kernel, this.#shapeOf(body), detail);
  step: Engine["step"] = (bodies) => stepOf(this.#kernel, bodies.map(this.#shapeOf));
  #shapeOf = (body: Body) => this.#named(body).shape;

  release(body: Body) {
    this.#kernel.release(this.#named(body).shape);
    this.#bodies.delete(body);
  }

  #part(part: MeasurePart, keep: KeepShape) {
    const named = this.#bodies.get(part.body);
    return named === undefined ? undefined : pickedShape(this.#kernel, named.shape, part, keep);
  }

  #measure<T extends number | Point>(work: (keep: KeepShape) => T | undefined): T | undefined {
    return measured(() => this.#run(work));
  }

  #run<T>(work: (keep: KeepShape) => T, atFault?: (error: OcctError) => string[]): T {
    return withShapes(this.#kernel, work, atFault);
  }

  #hold(named: Named): Body {
    try {
      if (!this.#kernel.isSolid(named.shape) || !this.#kernel.isValid(named.shape))
        throw new EngineFailure("impossible");
      if (!named.allowsUnnamed && named.names.some((names) => !names.length))
        throw new Error("The engine lost track of a face");
      return this.#own(named);
    } catch (error) {
      this.#kernel.release(named.shape);
      throw error;
    }
  }

  #own(named: Named): Body {
    const body = { handle: named.shape };
    this.#bodies.set(body, named);
    return body;
  }

  #named(body: Body) {
    const named = this.#bodies.get(body);
    if (!named) throw new Error("The body was released or belongs to another engine");
    return named;
  }
}
