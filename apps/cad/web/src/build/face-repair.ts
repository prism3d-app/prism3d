import { isBodyId, readShape } from "@prism3d/shared/cad/shape";
import { faceLeaf } from "../design/fields";
import { readReference } from "../design/references";
import type { Body, Engine, Topology } from "../engine/engine";
import { find, referenceTo } from "../engine/find";
import type { BuiltBody } from "./builder";
import { acceptsEndFace } from "./face-end";
import type { Failure } from "./failure";
import type { Job } from "./jobs";
import type { Shapes } from "./site";

export interface FaceRepair {
  readonly step: string;
  readonly field: string;
}

export interface FacePick {
  readonly body: string;
  readonly index: number;
}

const indexOfFace = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function readFacePick(value: unknown): FacePick | undefined {
  const read = readShape(value, { body: isBodyId, index: indexOfFace });
  return read.ok ? read.value : undefined;
}

type FaceAllowed = (body: Body, index: number) => boolean;

function allowedEndFace(job: Job, before: Shapes, engine: Pick<Engine, "flatFace">): FaceAllowed {
  const reference = readReference(job.input["profile"]);
  const sketch = reference?.kind === "step" ? before.sketches.get(reference.step) : undefined;
  return (body, index) =>
    !!sketch && acceptsEndFace(sketch, engine.flatFace(body, index), job.input["reverse"] === true);
}

function repairField(failure: Failure) {
  switch (failure.reason) {
    case "missing":
    case "ambiguous":
    case "sketch-plane":
    case "extrude-end-face":
      return failure.field;
    default:
      return undefined;
  }
}

export function faceRepairSite(
  job: Job,
  failure: Failure,
  before: Shapes,
  engine: Pick<Engine, "flatFace">,
  topology: (body: Body) => Topology,
  show: (body: Body) => Omit<BuiltBody, "id">,
) {
  const field = repairField(failure);
  if (!field || !faceLeaf(job.leaves, field)) return undefined;
  const allowed =
    job.kind.type === "extrude" && field === "input.endFace" ? allowedEndFace(job, before, engine) : undefined;
  const site = new FaceRepairSite({ step: job.id, field }, before.bodies, topology, show, allowed);
  return site.hasChoice() ? site : undefined;
}

/** The exact bodies the failed step saw. The session keeps this only for that build's design state. */
export class FaceRepairSite {
  readonly #topologies: readonly Topology[];
  readonly #bodies: readonly (readonly [string, Body])[];

  constructor(
    readonly target: FaceRepair,
    bodies: ReadonlyMap<string, Body>,
    topologyOf: (body: Body) => Topology,
    private readonly show: (body: Body) => Omit<BuiltBody, "id">,
    private readonly allowed: FaceAllowed | undefined,
  ) {
    this.#bodies = [...bodies];
    this.#topologies = this.#bodies.map(([, body]) => topologyOf(body));
  }

  hasChoice() {
    // Surface form comes from the engine's drawing. Stop as soon as one usable face is known.
    return this.#bodies.some(([, body], at) =>
      this.show(body).drawing.forms.some((_, index) => this.#choice(body, at, index)),
    );
  }

  draw(): readonly BuiltBody[] {
    return this.#bodies.map(([id, body]) => ({ id, ...this.show(body) }));
  }

  referenceFor(pick: unknown) {
    const part = readFacePick(pick);
    if (!part) return undefined;
    const { body, index } = part;
    const at = this.#bodies.findIndex(([id]) => id === body);
    const entry = this.#bodies[at];
    return entry ? this.#choice(entry[1], at, index) : undefined;
  }

  #choice(body: Body, at: number, index: number) {
    if (this.show(body).drawing.forms[index]?.kind !== "flat" || this.allowed?.(body, index) === false)
      return undefined;
    return this.#reference(at, index);
  }

  #reference(body: number, index: number) {
    const reference = readReference(referenceTo(this.#topologies, "face", { body, index }));
    if (reference?.kind !== "face") return undefined;
    const found = find(this.#topologies, reference);
    return found.ok && found.part.body === body && found.part.index === index ? reference : undefined;
  }
}
