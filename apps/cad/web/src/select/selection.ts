import type { PartReference } from "../design/references";
import { find, referenceTo } from "../engine/find";
import { type Model, type Picked, samePart } from "./parts";

/** Its reference finds it in the next result. A part without one cannot be told from another there. */
interface Chosen extends Picked {
  readonly reference: PartReference | undefined;
}

const topologiesOf = (models: readonly Model[]) =>
  models.map(({ parts }) => parts?.topology ?? { faces: [], edges: [], corners: [] });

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

  get models() {
    return this.#models;
  }

  /** In the order they were picked. */
  get picked(): readonly Picked[] {
    return this.#chosen;
  }

  get pointed() {
    return this.#pointed;
  }

  /** Whether that is another part than before. */
  point(part: Picked | undefined) {
    if (samePart(part, this.#pointed)) return false;
    this.#pointed = part;
    return true;
  }

  /** A click selects only this part, or nothing beside the model. With `adds` it adds this part, or takes it out. */
  click(part: Picked | undefined, adds: boolean) {
    if (!adds) this.#chosen = part ? [this.#choose(part)] : [];
    else if (part) this.#toggle(part);
  }

  /** The second click of a double-click. On anything but an edge it does nothing more than the first. */
  clickAgain(part: Picked | undefined, adds: boolean) {
    if (part?.kind !== "edge") return;
    const run = runOf(part, this.#models);
    const kept = adds ? this.#chosen.filter((other) => !run.some((edge) => samePart(edge, other))) : [];
    this.#chosen = [...kept, ...run.map((edge) => this.#choose(edge))];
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
    const hidden = new Set(models.filter(({ isHidden }) => isHidden).map(({ id }) => id));
    this.#chosen = this.#chosen
      .flatMap((part) => (isSame(part) ? part : (this.#find(part) ?? [])))
      .filter(({ body }) => !hidden.has(body))
      .map((part) => this.#choose(part));
  }

  #find({ kind, reference }: Chosen): Picked | undefined {
    const found = reference && find(topologiesOf(this.#models), reference);
    const body = found?.ok && this.#models[found.part.body];
    return body ? { body: body.id, kind, index: found.part.index } : undefined;
  }

  #toggle(part: Picked) {
    const others = this.#chosen.filter((other) => !samePart(part, other));
    this.#chosen = others.length < this.#chosen.length ? others : [...others, this.#choose(part)];
  }

  #choose({ body, kind, index }: Picked): Chosen {
    const at = this.#models.findIndex(({ id }) => id === body);
    const reference = referenceTo(topologiesOf(this.#models), kind, { body: at, index });
    return { body, kind, index, reference };
  }
}
