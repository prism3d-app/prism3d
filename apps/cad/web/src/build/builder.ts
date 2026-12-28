import type { Drawing } from "@prism3d/shared/cad/kernel";
import type { Design, Step } from "../design/design";
import { type Input, type Leaf, rewriteFormulas } from "../design/fields";
import { evaluate, type Values } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import { sourcesOf } from "../design/references";
import type { StepTypes } from "../design/step-types";
import { type Body, type Engine, EngineFailure, type Topology } from "../engine/engine";
import type { BuildStep } from "./build-step";
import { type Failure, StepFailure } from "./failure";
import { NOTHING, type Shapes, StepSite } from "./site";

/** Plain data, so it can outlive the engine's body. */
export interface BuiltBody {
  readonly id: string;
  readonly topology: Topology;
  readonly drawing: Drawing;
}

export type Built =
  | { readonly ok: true; readonly bodies: readonly BuiltBody[] }
  | { readonly ok: false; readonly failures: ReadonlyMap<string, Failure> };

/** A step that is ready to run. Two with the same key make the same thing from the same start. */
interface Job {
  readonly id: string;
  readonly key: string;
  readonly kind: BuildStep;
  readonly input: Input;
  readonly leaves: readonly Leaf[];
}

/** What one step left. */
interface Layer {
  readonly id: string;
  readonly key: string;
  readonly made: readonly Body[];
  readonly after: Shapes;
  readonly failure?: Failure;
}

/** How far a drawn surface may be from the real one, in millimetres. */
const DRAWN_WITHIN = 0.02;
/** How long to work before looking whether something newer is wanted, in milliseconds. */
const WORK_FOR = 20;

function worthOf(formula: string, of: Parameters<typeof evaluate>[1], values: Values) {
  const result = evaluate(formula, of, values);
  // Commands and the reader refuse a design like this.
  if (!result.ok) throw new Error(`A formula could not be worked out: ${result.problem.reason}`);
  return result.value;
}

function failureOf(error: unknown): Failure {
  if (error instanceof StepFailure) return error.failure;
  if (error instanceof EngineFailure && error.reason === "impossible")
    return { reason: "impossible", items: error.items };
  throw error;
}

/**
 * Builds a design step by step, and keeps what each step left. The next design starts from the first step that differs.
 * After it throws, the engine cannot be trusted and both are to be replaced.
 */
export class Builder {
  #layers: readonly Layer[] = [];
  #runs = 0;
  readonly #topologies = new WeakMap<Body, Topology>();
  readonly #drawings = new WeakMap<Body, Drawing>();

  constructor(
    private readonly engine: Engine,
    private readonly types: StepTypes<BuildStep>,
    private readonly workFor = WORK_FOR,
  ) {}

  /** Undefined when another call came before this one was done. What it had built is used by that one. */
  async build(design: Design): Promise<Built | undefined> {
    this.#runs += 1;
    const run = this.#runs;
    const jobs = this.#jobs(design);
    const changed = jobs.findIndex(({ key }, at) => this.#layers[at]?.key !== key);
    this.#dropFrom(changed < 0 ? jobs.length : changed);
    const pause = this.#pauses(run);
    for (const job of jobs.slice(this.#layers.length)) {
      this.#layers = [...this.#layers, this.#layer(job)];
      if (!(await pause())) return undefined;
    }
    const failures = this.#layers.flatMap(({ id, failure }) => (failure ? [[id, failure] as const] : []));
    if (failures.length) return { ok: false, failures: new Map(failures) };
    const bodies: BuiltBody[] = [];
    for (const [id, body] of this.#after.bodies) {
      bodies.push({ id, ...this.#show(body) });
      if (!(await pause())) return undefined;
    }
    return { ok: true, bodies };
  }

  get #after() {
    return this.#layers.at(-1)?.after ?? NOTHING;
  }

  /** Lets messages in now and then, and says whether this run is still the one that is wanted. */
  #pauses(run: number) {
    let since = performance.now();
    return async () => {
      if (performance.now() - since >= this.workFor) {
        await new Promise((resolve) => setTimeout(resolve));
        since = performance.now();
      }
      return run === this.#runs;
    };
  }

  #jobs({ parameters, steps }: Design) {
    const worked = parameterValues(parameters);
    if (!worked.ok) throw new Error(`A parameter could not be worked out: ${worked.problem.reason}`);
    return steps.filter(({ enabled }) => enabled).map((step) => this.#job(step, worked.values));
  }

  #job(step: Step, values: Values): Job {
    const { id, type, version } = step;
    const kind = this.types.find(step);
    if (!kind) throw new Error(`Step type ${type} ${version} is not available`);
    const input = rewriteFormulas(kind.fields, step.input, (formula, of) => worthOf(formula, of, values));
    // A new name, or a formula that comes to the same size, changes nothing here.
    return { id, key: JSON.stringify([id, type, version, input]), kind, input, leaves: this.types.leaves(step) };
  }

  #layer({ id, key, kind, input, leaves }: Job): Layer {
    const before = this.#after;
    const unmet = this.#unmet(leaves);
    if (unmet) return { id, key, made: [], after: before, failure: unmet };
    const site = new StepSite(id, before, leaves, this.engine, (body) => this.#topologyOf(body));
    try {
      return { id, key, ...site.finish(kind.run(input, site)) };
    } catch (error) {
      const failure = failureOf(error);
      site.abandon();
      return { id, key, made: [], after: before, failure };
    }
  }

  /** The first thing a step points at whose own step is not there or made nothing. */
  #unmet(leaves: readonly Leaf[]): Failure | undefined {
    for (const leaf of leaves) {
      if (leaf.kind !== "reference") continue;
      for (const source of sourcesOf(leaf.reference)) {
        const layer = this.#layers.find(({ id }) => id === source);
        if (!layer) return { reason: "missing", field: leaf.field };
        if (layer.failure) return { reason: "source", step: source };
      }
    }
    return undefined;
  }

  /** Listing a large body takes a while, and each reference in each step looks through all of them. */
  #topologyOf(body: Body) {
    const topology = this.#topologies.get(body) ?? this.engine.topology(body);
    this.#topologies.set(body, topology);
    return topology;
  }

  #show(body: Body) {
    const drawing = this.#drawings.get(body) ?? this.engine.draw(body, DRAWN_WITHIN);
    this.#drawings.set(body, drawing);
    return { topology: this.#topologyOf(body), drawing };
  }

  #dropFrom(at: number) {
    for (const { made } of this.#layers.slice(at)) for (const body of made) this.engine.release(body);
    this.#layers = this.#layers.slice(0, at);
  }
}
