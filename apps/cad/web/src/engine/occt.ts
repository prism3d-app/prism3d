import { drawShape, type StepExchange, startKernel, takeStepBodies } from "@prism3d/shared/cad/kernel";
import { BooleanOp, type OcctError, type OcctKernel, type ShapeHandle, type Vec3 } from "occt-wasm";
import { type FaceName, faceNameOf } from "../design/names";
import { PlacedExtent } from "../step/inspection";
import {
  type Body,
  type BodyDrawing,
  type Curve,
  type Engine,
  EngineFailure,
  type InspectedStep,
  type MeasurePart,
  type Point,
  type Profile,
  type StepImport,
  type Topology,
} from "./engine";
import { followed, groups, type Named, roundedNames } from "./history";
import { formOf, linesOf, smoothEdges } from "./look";
import { angleBetween, measured, radiusOf, sizeOf } from "./measure";
import { directionOf, isClosed, middleOf, onPlane, SAME } from "./outline";
import { edgePlaces, holders, type KeepShape, pickedShape, point, topologyOf, withShapes } from "./parts";

/** History is asked for by hash. The answers used here are by place, so two equal hashes do no harm. */
const HASHES = 2 ** 31 - 1;
const operations = { join: BooleanOp.Fuse, cut: BooleanOp.Cut, keep: BooleanOp.Common };

const distance = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** The solid modeling engine. It runs in the design's worker, because one step can take a second. */
export class OcctEngine implements Engine {
  readonly #kernel: OcctKernel;
  // Separate kernels can issue the same numeric handle.
  readonly #bodies = new Map<Body, Named>();
  #inspected: { readonly source: Uint8Array; readonly solids: readonly ShapeHandle[] } | undefined;

  private constructor(kernel: OcctKernel) {
    this.#kernel = kernel;
  }

  static async start(wasm: URL | ArrayBuffer) {
    return new OcctEngine(await startKernel(wasm));
  }

  inspectStep(exchange: StepExchange): InspectedStep {
    const { source } = exchange;
    const units = exchange.lengthUnits();
    const names: (string | null)[] = [];
    const extent = new PlacedExtent();
    const read = exchange.takeSolids(this.#kernel, (shape, name) => {
      const box = this.#kernel.getBoundingBox(shape, { precise: true, useTriangulation: false });
      if (!Object.values(box).every(Number.isFinite)) return false;
      extent.add(box);
      names.push(name);
      return true;
    });
    if (read.status !== "ready") return read;
    for (const prior of this.#inspected?.solids ?? []) this.#kernel.release(prior);
    this.#inspected = { source, solids: read.solids };
    return { status: "ready", inspection: { units, sizeMm: extent.size(), names } };
  }

  importStep(source: Uint8Array): StepImport {
    const prepared = this.#inspected;
    if (prepared?.source === source) this.#inspected = undefined;
    const read =
      prepared?.source === source
        ? { status: "ready" as const, solids: prepared.solids }
        : takeStepBodies(source, this.#kernel);
    if (read.status !== "ready") return read;
    const bodies = read.solids.map((shape) => this.#own({ shape, names: [], allowsUnnamed: true }));
    return { status: "ready", bodies };
  }

  extrude(step: string, profile: Profile, length: number): Body {
    // The kernel would close the outline by itself and make a shape nobody drew. It never returns from a length of 0.
    if (!isClosed(profile.curves) || !(Math.abs(length) > SAME)) throw new EngineFailure("impossible");
    return this.#run((keep) => {
      const kernel = this.#kernel;
      const edges = profile.curves.map((curve) => keep(this.#edge(profile, curve)));
      const face = keep(kernel.makeFace(keep(kernel.makeWire(edges))));
      const { x, y, z } = directionOf(profile);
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
      const allowsUnnamed = inputs.some((input) => input.allowsUnnamed);
      return this.#kernel.getSubShapes(all.shape, "solid").map((solid) => {
        const places = this.#kernel.subShapesIndexed(all.shape, solid, "face");
        return this.#hold({ shape: solid, names: places.map((place) => all.names[place] ?? []), allowsUnnamed });
      });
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
        },
        forms: kernel.getSubShapes(shape, "face").map((face) => formOf(kernel, keep(face))),
      };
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
      if (!named.allowsUnnamed && named.names.some((names) => !names.length)) {
        throw new Error("The engine lost track of a face");
      }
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

  #edge(profile: Profile, curve: Curve) {
    if (curve.kind === "line")
      return this.#kernel.makeLineEdge(onPlane(profile, curve.from), onPlane(profile, curve.to));
    return this.#kernel.makeCircleEdge(onPlane(profile, curve.centre), directionOf(profile), curve.radius);
  }

  /** Joining curves into an outline can copy them, so each is known again by its middle. */
  #itemOf(profile: Profile, edge: ShapeHandle) {
    const middle = this.#kernel.getLinearCenterOfMass(edge);
    const curve = profile.curves.find((other) => distance(onPlane(profile, middleOf(other)), middle) < SAME);
    if (!curve) throw new Error("The engine lost track of a curve");
    return curve.item;
  }
}
