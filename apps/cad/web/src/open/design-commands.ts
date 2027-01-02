import { AgentTurn } from "../agent/turn";
import type { CutInput, ExtrudeInput } from "../build/extrude";
import type { FacePreviewRequest } from "../build/extrude-face-preview";
import type { FaceExtrudeInput } from "../build/face-end";
import type { FacePick } from "../build/face-repair";
import type { ViewPart } from "../build/measurement";
import type { RevolveInput } from "../build/revolve";
import type { SolidPreview } from "../build/solid-preview";
import type { SourceFiles } from "../design/source-files";
import type { ExportRequest, OpenWorker } from "./open-worker";
import { askCurrent } from "./requests";
import type { Shown } from "./worker-messages";

interface Site {
  readonly worker: () => OpenWorker | undefined;
  readonly shown: () => Shown;
  readonly readOnly: () => boolean;
  readonly confirmAgentAccess: () => boolean | Promise<boolean>;
  readonly notify: () => void;
  readonly hasDrawing: () => boolean;
  readonly changed: () => void;
}

/** Commands and transient reads are valid only for the open worker and the state the sender saw. */
export class DesignCommands {
  readonly agent = new AgentTurn({
    revision: () => this.#agentRevision(),
    design: () => this.site.shown().state,
    confirmAccess: () => this.site.confirmAgentAccess(),
    check: async (input, seen) => (await this.previewExtrude(seen, input))?.status === "ready",
    commit: (command, seen) => this.#runAgent(command, seen),
    changed: () => this.site.notify(),
  });

  constructor(private readonly site: Site) {}

  operationRevision = () => this.site.worker()?.operationRevision(this.site.shown(), this.site.readOnly());

  #agentRevision() {
    const { isBuilding, isPaused, stopped, failures } = this.site.shown();
    return isBuilding || isPaused || stopped || failures.size ? undefined : this.operationRevision();
  }

  run = async (command: unknown, files?: SourceFiles) => {
    const seen = this.site.shown().state.number;
    return this.#forChange()?.change((id) => ({ type: "run", id, command, seen, files }));
  };

  async #runAgent(command: unknown, seen: number) {
    const worker = this.site.worker();
    if (!worker || this.site.readOnly() || worker.isChanging || !this.#canEdit(seen)) return undefined;
    this.site.changed();
    return worker.change((id) => ({ type: "run", id, command, seen, by: "agent" }));
  }

  measure = async (seen: number, picks: readonly ViewPart[]) =>
    this.site.worker()?.measure(seen, picks, () => this.#isShown(seen));

  /** Undefined when the view changed meanwhile, or the file could not be written. */
  export = (request: ExportRequest) =>
    askCurrent(
      () => (this.site.shown().view?.number === request.seen ? this.site.worker() : undefined),
      (worker) => worker.export(request),
    );

  #isShown(seen: number) {
    const shown = this.site.shown();
    return !shown.stopped && shown.view?.number === seen && this.site.hasDrawing();
  }

  prepareFaceRepair = (seen: number) =>
    this.#readDrawing(
      seen,
      () => Boolean(this.site.shown().repair),
      (worker) => worker.prepareFaceRepair(seen),
    );

  previewExtrude = (seen: number, input: ExtrudeInput) => this.#previewSolid(seen, { kind: "extrude", input });

  drawAfterStep = (seen: number, step: string) =>
    askCurrent(
      () => {
        const { state, view, unavailable, stopped, isBuilding } = this.site.shown();
        const worker = this.site.worker();
        if (
          !unavailable &&
          !stopped &&
          !isBuilding &&
          !worker?.isChanging &&
          state.number === seen &&
          view?.number === seen
        )
          return worker;
        return undefined;
      },
      (worker) => worker.drawAfterStep(seen, step),
    );

  prepareExtrudeFace = async (seen: number, editing?: string) => {
    const reply = await this.#facePreview(seen, { kind: "prepare", editing });
    return reply?.kind === "prepare" ? reply.drawing : undefined;
  };

  previewExtrudeFace = async (seen: number, input: FaceExtrudeInput, editing?: string) => {
    const reply = await this.#facePreview(seen, { kind: "preview", input, editing });
    return reply?.kind === "preview" ? reply.result : undefined;
  };

  #facePreview(seen: number, request: FacePreviewRequest) {
    return this.#readDrawing(
      seen,
      () => !this.site.shown().isBuilding && !this.site.worker()?.isChanging,
      (worker) => worker.extrudeFace(seen, request),
    );
  }

  previewRevolve = (seen: number, input: RevolveInput, editing?: string) =>
    this.#previewSolid(seen, { kind: "revolve", input, editing });

  #previewSolid(seen: number, request: SolidPreview) {
    const current = () => {
      const shown = this.site.shown();
      const worker = this.site.worker();
      return !!worker && !worker.isChanging && !shown.isBuilding && shown.view?.number === seen && !shown.stopped;
    };
    return this.#readDrawing(seen, current, (worker) => worker.previewSolid(seen, request));
  }

  /** Separate mesh-only drawing: uncut target first, then the solids the cut would remove. */
  previewCut = (seen: number, input: CutInput, editing?: string) =>
    this.#readDrawing(
      seen,
      () => {
        const shown = this.site.shown();
        return !shown.isBuilding && (editing !== undefined || shown.view?.number === seen);
      },
      (worker) => worker.previewCut(seen, input, editing),
    );

  replaceFace = async (seen: number, part: FacePick) => {
    if (!this.site.shown().repair || !this.#canEdit(seen)) return undefined;
    return this.#forChange()?.change((id) => ({ type: "replace-face", id, seen, part }));
  };

  undo = () => this.#step("undo");
  redo = () => this.#step("redo");

  undoIfCurrent = (seen: number) => {
    if (!this.site.worker()?.isChanging && this.#canEdit(seen) && this.site.shown().canUndo) this.undo();
  };

  #readDrawing<T>(seen: number, isCurrent: () => boolean, ask: (worker: OpenWorker) => Promise<T | undefined>) {
    return askCurrent(() => (this.#canEdit(seen) && isCurrent() ? this.site.worker() : undefined), ask);
  }

  #canEdit(seen: number) {
    const shown = this.site.shown();
    return !this.site.readOnly() && !shown.unavailable && seen === shown.state.number;
  }

  #forChange() {
    const worker = this.site.worker();
    if (!worker || this.site.readOnly() || this.agent.busy) return undefined;
    this.site.changed();
    return worker;
  }

  #step(type: "undo" | "redo") {
    void this.#forChange()?.change((id) => ({ type, id }));
  }
}
