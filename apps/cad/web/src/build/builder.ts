import type { Design, Step } from "../design/design";
import { faceLeaf, type Input, type Leaf, rewriteFormulas } from "../design/fields";
import { evaluate, type Values } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import { sourcesOf } from "../design/references";
import type { StepTypes } from "../design/step-types";
import type { Body, BodyDrawing, Engine, Topology } from "../engine/engine";
import { writeExport } from "../export/write";
import type { Files } from "../package/package";
import type { BuildStep } from "./build-step";
import { CUT_UNAVAILABLE, cutPreviewSite, cutSites, drawCut } from "./cut-preview";
import { drawExtrusion } from "./extrude";
import { FaceRepairSite } from "./face-repair";
import { type Failure, failureOf } from "./failure";
import { measure } from "./measurement";
import { NOTHING, type Shapes, StepSite, sketchFramesOf } from "./site";

/** Plain data, so it can outlive the engine's body. */
export interface BuiltBody {
  readonly id: string;
  readonly topology: Topology;
  readonly drawing: BodyDrawing;
}

export type Built =
  | { readonly ok: true; readonly bodies: readonly BuiltBody[] }
  | {
      readonly ok: false;
      readonly failures: ReadonlyMap<string, Failure>;
      readonly repair?: FaceRepairSite | undefined;
    };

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

/**
 * Builds a design step by step, and keeps what each step left. The next design starts from the first step that differs.
 * After it throws, the engine cannot be trusted and both are to be replaced.
 */
export class Builder {
  #layers: readonly Layer[] = [];
  #runs = 0;
  #ready: { readonly design: Design; readonly bodies: readonly BuiltBody[] } | undefined;
  #shown = NOTHING;
  #shownCuts = cutSites([], []);
  /** Ownership passes here only for shown bodies whose creating layers were dropped. */
  readonly #detached = new Set<Body>();
  readonly #topologies = new WeakMap<Body, Topology>();
  readonly #drawings = new WeakMap<Body, BodyDrawing>();

  constructor(
    private readonly engine: Engine,
    private readonly types: StepTypes<BuildStep>,
    private readonly options: { readonly files?: Files | undefined; readonly workFor?: number } = {},
  ) {}

  /**
   * Undefined when another call or `cancel` came before this one was done. What it had built is used by the next one.
   * `onStep` hears of each step before it runs.
   */
  async build(design: Design, onStep: (step: string) => void = () => undefined): Promise<Built | undefined> {
    this.cancel();
    const run = this.#runs;
    const jobs = this.#jobs(design);
    const changed = jobs.findIndex(({ key }, at) => this.#layers[at]?.key !== key);
    this.#dropFrom(changed < 0 ? jobs.length : changed);
    const pause = this.#pauses();
    for (const job of jobs.slice(this.#layers.length)) {
      onStep(job.id);
      this.#layers = [...this.#layers, this.#layer(job)];
      await pause();
      if (run !== this.#runs) return undefined;
    }
    const failures = this.#layers.flatMap(({ id, failure }) => (failure ? [[id, failure] as const] : []));
    if (failures.length) return { ok: false, failures: new Map(failures), repair: this.#repair(jobs) };
    const bodies: BuiltBody[] = [];
    for (const [id, body] of this.#after.bodies) {
      bodies.push({ id, ...this.#show(body) });
      await pause();
      if (run !== this.#runs) return undefined;
    }
    this.#ready = { design, bodies };
    return { ok: true, bodies };
  }

  /** What is being built is no longer wanted. */
  cancel() {
    this.#runs += 1;
    this.#ready = undefined;
  }

  /** A finished build isn't necessarily shown. Only publication replaces the retained solids. */
  show(bodies: readonly BuiltBody[]) {
    if (bodies !== this.#ready?.bodies) throw new Error("Only the latest completed build can be shown");
    this.#shownCuts = cutSites(this.#ready.design.steps, this.#layers);
    this.#ready = undefined;
    for (const body of this.#detached) this.engine.release(body);
    this.#detached.clear();
    this.#shown = this.#after;
    return { ...sketchFramesOf(this.#shown), sketches: this.#shown.sketches };
  }

  measure(picks: unknown) {
    return measure(this.engine, this.#shown.bodies, (body) => this.#topologyOf(body), picks);
  }

  /** A file of solids in view. */
  write = (...given: Parameters<typeof writeExport> extends [unknown, unknown, ...infer Rest] ? Rest : never) =>
    writeExport(this.engine, this.#shown.bodies, ...given);

  previewExtrude(design: Design, input: unknown) {
    return drawExtrusion(this.engine, this.#shown.sketches, design, input, DRAWN_WITHIN);
  }

  previewCut(design: Design, input: unknown, editing: unknown, from: "shown" | "failed") {
    const site =
      from === "shown"
        ? cutPreviewSite(this.#shown, this.#shownCuts, input, editing)
        : cutPreviewSite(NOTHING, cutSites(design.steps, this.#layers), input, editing);
    return site ? drawCut(this.engine, design, site, DRAWN_WITHIN) : CUT_UNAVAILABLE;
  }

  get #after() {
    return this.#layers.at(-1)?.after ?? NOTHING;
  }

  /** Lets messages in now and then. Another run can start meanwhile, also when it does not wait. */
  #pauses() {
    let since = performance.now();
    return async () => {
      if (performance.now() - since < (this.options.workFor ?? WORK_FOR)) return;
      await new Promise((resolve) => setTimeout(resolve));
      since = performance.now();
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
    const site = new StepSite(id, before, leaves, this.engine, (body) => this.#topologyOf(body), this.options.files);
    try {
      return { id, key, ...site.finish(kind.run(input, site)) };
    } catch (error) {
      const failure = failureOf(error);
      site.abandon();
      return { id, key, made: [], after: before, failure };
    }
  }

  #repair(jobs: readonly Job[]) {
    const at = this.#layers.findIndex(({ failure }) => failure !== undefined);
    const failure = this.#layers[at]?.failure;
    const job = jobs[at];
    if (!job || !failure) return undefined;
    if (failure.reason !== "missing" && failure.reason !== "ambiguous" && failure.reason !== "sketch-plane")
      return undefined;
    if (!faceLeaf(job.leaves, failure.field)) return undefined;
    const before = this.#layers[at - 1]?.after ?? NOTHING;
    const repair = new FaceRepairSite(
      { step: job.id, field: failure.field },
      before.bodies,
      (body) => this.#topologyOf(body),
      (body) => this.#show(body),
    );
    return repair.hasChoice() ? repair : undefined;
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
    if (at >= this.#layers.length) return;
    const shown = new Set(this.#shown.bodies.values());
    for (const { original } of this.#shownCuts.values()) shown.add(original);
    for (const { made } of this.#layers.slice(at)) {
      for (const body of made) {
        if (shown.has(body)) this.#detached.add(body);
        else this.engine.release(body);
      }
    }
    this.#layers = this.#layers.slice(0, at);
  }
}
