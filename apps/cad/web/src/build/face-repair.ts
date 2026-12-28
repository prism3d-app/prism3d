import { isBodyId, readShape } from "@prism3d/shared/cad/shape";
import { readReference } from "../design/references";
import type { Body, Topology } from "../engine/engine";
import { find, referenceTo } from "../engine/find";
import type { BuiltBody } from "./builder";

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

/** The exact bodies the failed step saw. The session keeps this only for that build's design state. */
export class FaceRepairSite {
  readonly #topologies: readonly Topology[];
  readonly #bodies: readonly (readonly [string, Body])[];

  constructor(
    readonly target: FaceRepair,
    bodies: ReadonlyMap<string, Body>,
    topologyOf: (body: Body) => Topology,
    private readonly show: (body: Body) => Omit<BuiltBody, "id">,
  ) {
    this.#bodies = [...bodies];
    this.#topologies = this.#bodies.map(([, body]) => topologyOf(body));
  }

  hasChoice() {
    // Surface form comes from the engine's drawing. Stop as soon as one usable face is known.
    return this.#bodies.some(([, body], at) =>
      this.show(body).drawing.forms.some((form, index) => form.kind === "flat" && this.#reference(at, index)),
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
    if (!entry || this.show(entry[1]).drawing.forms[index]?.kind !== "flat") return undefined;
    return this.#reference(at, index);
  }

  #reference(body: number, index: number) {
    const reference = readReference(referenceTo(this.#topologies, "face", { body, index }));
    if (reference?.kind !== "face") return undefined;
    const found = find(this.#topologies, reference);
    return found.ok && found.part.body === body && found.part.index === index ? reference : undefined;
  }
}
