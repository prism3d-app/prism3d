import type { Design } from "../design/design";
import type { Leaf } from "../design/fields";
import { sourcesOf } from "../design/references";
import type { SourceReader } from "../design/source-files";
import type { StepTypes } from "../design/step-types";
import type { Body, BodyDrawing, Engine, Topology } from "../engine/engine";
import { writeExport } from "../export/write";
import type { Files } from "../package/package";
import type { BuildStep } from "./build-step";
import { CUT_UNAVAILABLE, cutPreviewSite, cutSites, drawCut } from "./cut-preview";
import { drawExtrusion } from "./extrude";
import { extrusionSites, type FacePreviewRequest, readFacePreview } from "./extrude-face-preview";
import { type FaceRepairSite, faceRepairSite } from "./face-repair";
import { type Failure, failureOf } from "./failure";
import { type Job, jobsFor } from "./jobs";
import { measure } from "./measurement";
import { NOTHING, type Shapes, StepSite, sketchFramesOf } from "./site";
import { drawRevolve, revolvePrefix, type SolidPreview } from "./solid-preview";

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

/**
 * Builds a design step by step, and keeps what each step left. The next design starts from the first step that differs.
 * After it throws, the engine cannot be trusted and both are to be replaced.
 */
export class Builder {
  #layers: readonly Layer[] = [];
  #runs = 0;
  #ready: { readonly design: Design; readonly bodies: readonly BuiltBody[] } | undefined;
  #shown = NOTHING;
  #shownLayers = new Map<string, Shapes>();
  #shownCuts = cutSites([], []);
  #shownExtrusions = new Map<string, Shapes>();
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
  async build(
    design: Design,
    onStep: (step: string) => void = () => undefined,
    files: SourceReader | undefined = this.options.files,
  ): Promise<Built | undefined> {
    this.cancel();
    const run = this.#runs;
    const jobs = jobsFor(design, this.types, files);
    const changed = jobs.findIndex(({ key }, at) => this.#layers[at]?.key !== key);
    this.#dropFrom(changed < 0 ? jobs.length : changed);
    const pause = this.#pauses();
    for (const job of jobs.slice(this.#layers.length)) {
      onStep(job.id);
      this.#layers = [...this.#layers, this.#layer(job, files)];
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
    this.#shownLayers = new Map(this.#layers.map(({ id, after }) => [id, after]));
    this.#shownCuts = cutSites(this.#ready.design.steps, this.#layers);
    this.#shownExtrusions = extrusionSites(this.#ready.design, this.#layers);
    this.#ready = undefined;
    for (const body of this.#detached) this.engine.release(body);
    this.#detached.clear();
    this.#shown = this.#after;
    return { ...sketchFramesOf(this.#shown), sketches: this.#shown.sketches };
  }

  measure = (picks: unknown) => measure(this.engine, this.#shown.bodies, this.#topologyOf, picks);
  /** The caller must name a step from the current published build. No layer is run or published here. */
  drawAfter(design: Design, step: string) {
    const at = design.steps.findIndex(({ id }) => id === step);
    if (at < 0) return undefined;
    const last = design.steps.slice(0, at + 1).findLast(({ enabled }) => enabled);
    const prefix = last ? this.#shownLayers.get(last.id) : NOTHING;
    return prefix && [...prefix.bodies].map(([id, body]) => ({ id, mesh: this.#show(body).drawing.mesh }));
  }

  /** A file of solids in view. */
  write = (...given: Parameters<typeof writeExport> extends [unknown, unknown, ...infer Rest] ? Rest : never) =>
    writeExport(this.engine, this.#shown.bodies, ...given);

  previewSolid(design: Design, request: SolidPreview) {
    if (this.#ready || !request) return undefined;
    if (request.kind === "extrude")
      return drawExtrusion(this.engine, this.#shown.sketches, design, request.input, DRAWN_WITHIN);
    if (request.kind !== "revolve") return undefined;
    const source = revolvePrefix(this.#shown, this.#layers, design, request.editing);
    if (!source) return undefined;
    return drawRevolve(
      design,
      request.input,
      DRAWN_WITHIN,
      (id, leaves) => new StepSite(id, source, leaves, this.engine, (body) => this.#topologyOf(body), undefined),
      (body, tolerance) => this.engine.draw(body, tolerance).mesh,
    );
  }

  previewCut(design: Design, input: unknown, editing: unknown, from: "shown" | "failed") {
    const site =
      from === "shown"
        ? cutPreviewSite(this.#shown, this.#shownCuts, input, editing)
        : cutPreviewSite(NOTHING, cutSites(design.steps, this.#layers), input, editing);
    return site ? drawCut(this.engine, design, site, DRAWN_WITHIN) : CUT_UNAVAILABLE;
  }

  extrudeFace(design: Design, request: FacePreviewRequest, failed = false) {
    const sites = failed ? extrusionSites(design, this.#layers) : this.#shownExtrusions;
    const source = request.editing === undefined ? this.#shown : sites.get(request.editing);
    return readFacePreview(this.engine, design, source, request, DRAWN_WITHIN, this.#topologyOf, this.#show);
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

  #layer({ id, key, kind, input, leaves }: Job, files: SourceReader | undefined): Layer {
    const before = this.#after;
    const unmet = this.#unmet(leaves);
    if (unmet) return { id, key, made: [], after: before, failure: unmet };
    const site = new StepSite(id, before, leaves, this.engine, (body) => this.#topologyOf(body), files);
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
    const before = this.#layers[at - 1]?.after ?? NOTHING;
    return faceRepairSite(
      job,
      failure,
      before,
      this.engine,
      (body) => this.#topologyOf(body),
      (body) => this.#show(body),
    );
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
  #topologyOf = (body: Body) => {
    const topology = this.#topologies.get(body) ?? this.engine.topology(body);
    this.#topologies.set(body, topology);
    return topology;
  };

  #show = (body: Body) => {
    const drawing = this.#drawings.get(body) ?? this.engine.draw(body, DRAWN_WITHIN);
    this.#drawings.set(body, drawing);
    return { topology: this.#topologyOf(body), drawing };
  };

  #dropFrom(at: number) {
    if (at >= this.#layers.length) return;
    const shown = new Set<Body>();
    for (const { bodies } of this.#shownLayers.values()) for (const body of bodies.values()) shown.add(body);
    for (const { made } of this.#layers.slice(at)) {
      for (const body of made) {
        if (shown.has(body)) this.#detached.add(body);
        else this.engine.release(body);
      }
    }
    this.#layers = this.#layers.slice(0, at);
  }
}
