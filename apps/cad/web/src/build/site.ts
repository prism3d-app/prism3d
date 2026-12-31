import type { FileDigest } from "@prism3d/shared/cad";
import { bodyStep } from "../design/design";
import type { Leaf } from "../design/fields";
import {
  type EdgeReference,
  type FaceReference,
  type PartReference,
  type Reference,
  sameReference,
} from "../design/references";
import type { SourceReader } from "../design/source-files";
import type { Body, Engine, Plane, Topology } from "../engine/engine";
import { faceFrame } from "../engine/face-frame";
import { find } from "../engine/find";
import type { BuiltSketch, Made, Modeling, Site, SketchFrame } from "./build-step";
import { StepFailure } from "./failure";

/** What there is after a step. */
export interface Shapes {
  readonly bodies: ReadonlyMap<string, Body>;
  readonly sketches: ReadonlyMap<string, BuiltSketch>;
}

export const NOTHING: Shapes = { bodies: new Map(), sketches: new Map() };

export function sketchFramesOf({ sketches }: Shapes) {
  const frames = new Map<string, SketchFrame>();
  for (const [id, { frame, support }] of sketches) if (frame && support) frames.set(id, { ...frame, support });
  return frames.size ? { sketchFrames: frames } : {};
}

type TopologyOf = (body: Body) => Topology;

/** The engine, with a note of every body it makes. */
function noting(engine: Engine, topology: TopologyOf, made: Set<Body>): Modeling {
  const note = (body: Body) => {
    made.add(body);
    return body;
  };
  return {
    extrude: (...given) => note(engine.extrude(...given)),
    revolve: (...given) => note(engine.revolve(...given)),
    combine: (...given) => engine.combine(...given).map(note),
    round: (...given) => note(engine.round(...given)),
    volume: (body) => engine.volume(body),
    bounds: (body) => engine.bounds(body),
    topology,
  };
}

/** Where one step runs. */
export class StepSite implements Site {
  readonly engine: Modeling;
  readonly #made = new Set<Body>();

  constructor(
    readonly step: string,
    private readonly before: Shapes,
    private readonly leaves: readonly Leaf[],
    private readonly owner: Engine,
    private readonly topologyOf: TopologyOf,
    private readonly files: SourceReader | undefined,
  ) {
    this.engine = noting(owner, topologyOf, this.#made);
  }

  get bodies() {
    return this.before.bodies;
  }

  attachment(file: FileDigest) {
    const declared = this.leaves.some((leaf) => leaf.kind === "attachment" && leaf.digest === file);
    return declared ? this.files?.get(file) : undefined;
  }

  importStep(file: FileDigest) {
    const bytes = this.attachment(file);
    if (!bytes) throw new StepFailure({ reason: "attachment", problem: "missing" });
    const read = this.owner.importStep(this.step, bytes);
    if (read.status !== "ready") throw new StepFailure({ reason: "attachment", problem: read.status });
    for (const body of read.bodies) this.#made.add(body);
    return read.bodies;
  }

  body(reference: Extract<Reference, { kind: "body" }>) {
    return this.bodies.get(reference.body) ?? this.#lost("missing", reference);
  }

  sketch(reference: Extract<Reference, { kind: "step" | "item" }>) {
    return this.before.sketches.get(reference.step) ?? this.#lost("missing", reference);
  }

  find(reference: PartReference) {
    const ids = [...this.bodies.keys()];
    const found = find([...this.bodies.values()].map(this.topologyOf), reference);
    if (!found.ok) return this.#lost(found.reason, reference);
    return { body: ids[found.part.body] ?? "", index: found.part.index };
  }

  edge(reference: EdgeReference) {
    const { body, index } = this.find(reference);
    return this.owner.edgeCurve(this.body({ kind: "body", body }), index);
  }

  flatFace(reference: FaceReference) {
    const { body, index } = this.find(reference);
    return this.owner.flatFace(this.body({ kind: "body", body }), index);
  }

  frame(reference: FaceReference, plane: Plane) {
    const { body, index } = this.find(reference);
    const flat = this.owner.flatFace(this.body({ kind: "body", body }), index);
    if (!flat) throw new StepFailure({ reason: "sketch-plane", field: "input.face", problem: "not-planar" });
    const frame = faceFrame(plane, flat.normal, flat.point);
    if (!frame) throw new StepFailure({ reason: "sketch-plane", field: "input.face", problem: "degenerate" });
    return { frame, support: body };
  }

  /** What there is now, and the new bodies in it. Everything else the step made is let go. */
  finish({ bodies = this.bodies, sketch }: Made) {
    const stranger = [...bodies.keys()].find((id) => !this.bodies.has(id) && bodyStep(id) !== this.step);
    if (stranger !== undefined) throw new Error(`Step ${this.step} made a body under another step's name, ${stranger}`);
    const kept = new Set(bodies.values());
    const made = [...this.#made].filter((body) => kept.has(body));
    this.#release((body) => !kept.has(body));
    const { sketches } = this.before;
    return { made, after: { bodies, sketches: sketch ? new Map(sketches).set(this.step, sketch) : sketches } };
  }

  abandon() {
    this.#release(() => true);
  }

  #release(isLoose: (body: Body) => boolean) {
    for (const body of this.#made) if (isLoose(body)) this.owner.release(body);
  }

  #lost(reason: "missing" | "ambiguous", reference: Reference): never {
    const direct = this.leaves.filter((leaf) => leaf.kind === "reference" && leaf.value === reference);
    const [leaf, ...others] = direct.length
      ? direct
      : this.leaves.filter((leaf) => leaf.kind === "reference" && sameReference(leaf.reference, reference));
    // A copied reference cannot identify which input to edit when several fields held the same value.
    throw new StepFailure({ reason, field: !others.length && leaf ? leaf.field : "input" });
  }
}
