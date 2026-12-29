import type { PartReference } from "../design/references";
import { find, referenceTo } from "../engine/find";
import { type Model, type PartKind, type Picked, samePart, wholeBody } from "./parts";

/** Its reference finds it in the next result. A part without one cannot be told from another there. */
export interface Chosen extends Picked {
  readonly reference: PartReference | undefined;
}

type PickMode = PartKind | "measure";

const topologiesOf = (models: readonly Model[]) =>
  models.map(({ parts }) => parts?.topology ?? { faces: [], edges: [], corners: [] });

const topologyList = { face: "faces", edge: "edges", corner: "corners" } as const;
const keyOf = ({ body, kind, index }: Picked) => `${body}:${kind}:${index}`;
const canMeasure = (parts: readonly Picked[]) =>
  parts.length <= 1 || (parts.length === 2 && parts.every(({ kind }) => kind !== "body"));

/** The edges that run on from this one without a bend, and the edge itself. */
function runOf({ index, ...edge }: Picked, models: readonly Model[]): Picked[] {
  const smooth = models.find(({ id }) => id === edge.body)?.parts?.lines.smooth ?? [];
  // Edges that are added while it goes through them are gone through too.
  const run = new Set([index]);
  for (const one of run) for (const next of smooth[one] ?? []) run.add(next);
  return [...run].map((at) => ({ ...edge, index: at }));
}

/** The parts that a person picked, and the one they point at. It is only in the view, and never in the design. */
export class Selection {
  #models: readonly Model[] = [];
  #chosen: readonly Chosen[] = [];
  #pointed: Picked | undefined;
  #mode: PickMode | undefined;
  #keyed: readonly Chosen[] | undefined;
  #keys: ReadonlySet<string> = new Set();

  get models() {
    return this.#models;
  }

  /** In the order they were picked. */
  get picked(): readonly Chosen[] {
    return this.#chosen;
  }

  get pointed() {
    return this.#pointed;
  }

  get wanted() {
    return this.#mode === "measure" ? undefined : this.#mode;
  }

  get measuring() {
    return this.#mode === "measure";
  }

  /** A modeling tool owns the kind it needs. */
  request(kind: PartKind | undefined) {
    this.#setMode(kind);
  }

  /** Measure accepts one body, or up to two of its smaller parts. */
  measure(active: boolean) {
    if (active || this.measuring) this.#setMode(active ? "measure" : undefined);
  }

  #setMode(mode: PickMode | undefined) {
    if (this.#mode === mode) return;
    this.#mode = mode;
    this.#pointed = undefined;
    if (this.measuring) {
      if (!canMeasure(this.#chosen)) this.clear();
    } else if (mode) this.#chosen = this.#chosen.filter(({ kind }) => this.allows(kind));
  }

  allows(kind: PartKind) {
    return this.measuring || this.#mode === undefined || this.#mode === kind;
  }

  has(part: Picked) {
    if (this.#keyed !== this.#chosen) {
      this.#keyed = this.#chosen;
      this.#keys = new Set(this.#chosen.map(keyOf));
    }
    return this.#keys.has(keyOf(part));
  }

  #canPick({ body, kind, index }: Picked) {
    const model = this.#models.find(({ id }) => id === body);
    const parts = model?.parts;
    if (!parts || model?.isHidden || !this.allows(kind)) return false;
    return kind === "body" ? index === 0 : parts.topology[topologyList[kind]][index] !== undefined;
  }

  /** Whether that is another part than before. */
  point(part: Picked | undefined) {
    if (part && !this.#canPick(part)) part = undefined;
    if (samePart(part, this.#pointed)) return false;
    this.#pointed = part;
    return true;
  }

  /** A click selects only this part, or nothing beside the model. With `adds` it adds this part, or takes it out. */
  click(part: Picked | undefined, adds: boolean) {
    if (part && !this.#canPick(part)) return;
    if (this.measuring) this.#pickForMeasure(part);
    else if (!adds && !this.#mode) this.#chosen = part ? [this.#choose(part)] : [];
    else if (part) this.#toggle(part);
  }

  #pickForMeasure(part: Picked | undefined) {
    if (!part) return this.clear();
    if (!this.has(part) && !canMeasure([...this.#chosen, part])) this.clear();
    this.#toggle(part);
  }

  /** The second click of a double-click. On anything but an edge it does nothing more than the first. */
  clickAgain(part: Picked | undefined, adds: boolean) {
    if (this.measuring) return;
    if (this.#mode) return this.click(part, adds);
    if (part?.kind !== "edge" || !this.#canPick(part)) return;
    const run = runOf(part, this.#models);
    const kept = adds ? this.#chosen.filter((other) => !run.some((edge) => samePart(edge, other))) : [];
    this.#chosen = [...kept, ...run.map((edge) => this.#choose(edge))];
  }

  /** Gathering a set does not toggle the parts already in it. */
  add(parts: readonly Picked[]) {
    if (this.measuring) return;
    const keys = new Set(this.#chosen.map(keyOf));
    const topologies = topologiesOf(this.#models);
    const added: Chosen[] = [];
    for (const part of parts) {
      const key = keyOf(part);
      if (keys.has(key) || !this.#canPick(part)) continue;
      keys.add(key);
      added.push(this.#choose(part, topologies));
    }
    this.#chosen = [...this.#chosen, ...added];
  }

  clear() {
    this.#chosen = [];
  }

  /** The model was built again, or a body was hidden or shown. Parts that are gone or hidden are let go of. */
  follow(models: readonly Model[]) {
    const before = this.#models;
    this.#models = models;
    this.#pointed = undefined;
    if (!this.#chosen.length) return;
    const isSame = (part: Picked) => {
      const parts = (all: readonly Model[]) => all.find(({ id }) => id === part.body)?.parts;
      return parts(models) !== undefined && parts(models) === parts(before);
    };
    const bodies = new Set(models.filter(({ isHidden, parts }) => parts && !isHidden).map(({ id }) => id));
    const topologies = topologiesOf(models);
    this.#chosen = this.#chosen
      .flatMap((part) => (part.kind === "body" || isSame(part) ? part : (this.#find(part, topologies) ?? [])))
      .filter(({ body }) => bodies.has(body))
      .map((part) => this.#choose(part, topologies));
  }

  #find({ reference }: Chosen, topologies: ReturnType<typeof topologiesOf>): Picked | undefined {
    if (!reference) return undefined;
    const found = find(topologies, reference);
    if (!found.ok) return undefined;
    const body = this.#models[found.part.body];
    return body ? { body: body.id, kind: reference.kind, index: found.part.index } : undefined;
  }

  #toggle(part: Picked) {
    const others = this.#chosen.filter((other) => !samePart(part, other));
    this.#chosen = others.length < this.#chosen.length ? others : [...others, this.#choose(part)];
  }

  #choose({ body, kind, index }: Picked, topologies = topologiesOf(this.#models)): Chosen {
    if (kind === "body") return { ...wholeBody(body), reference: undefined };
    const at = this.#models.findIndex(({ id }) => id === body);
    // A box can pick many parts at once. Don't resolve their names until a tool or rebuild needs them.
    return {
      body,
      kind,
      index,
      get reference() {
        return referenceTo(topologies, kind, { body: at, index });
      },
    };
  }
}
