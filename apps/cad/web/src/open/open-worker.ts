import type { CutInput } from "../build/extrude";
import type { FacePreviewRequest } from "../build/extrude-face-preview";
import { type Measurement, readMeasurement, type ViewPart } from "../build/measurement";
import type { SolidPreview } from "../build/solid-preview";
import type { Exported } from "../export/write";
import { type CutPreview, readCutPreview } from "./cut-preview";
import type { Drawn } from "./drawing";
import type { FacePreviewReply } from "./extrude-face-preview";
import { LAST_WRITE, Requests } from "./requests";
import type { DesignWorker } from "./start-worker";
import type { Answer, FromWorker, SeparateDrawing, Shown, ToWorker } from "./worker-messages";

export type WorkerNote = Exclude<
  FromWorker,
  SeparateDrawing | { type: "measured" | "cut-preview-drawn" | "extrude-face-result" | "exported" }
>;
export type ExportRequest = Omit<Extract<ToWorker, { type: "export" }>, "type" | "id">;
type ChangeRequest = Extract<ToWorker, { type: "run" | "undo" | "redo" | "replace-face" }>;

/** Request replies belong to one worker, not to the next one that opens the design. */
export class OpenWorker {
  readonly #changes = new Requests<Answer>();
  readonly #files = new Requests<Blob>();
  readonly #exports = new Requests<Exported>();
  readonly #repairs = new Requests<Drawn>();
  readonly #previews = new Requests<Drawn>();
  readonly #historyDrawings = new Requests<Drawn>();
  readonly #cutPreviews = new Requests<CutPreview>();
  readonly #facePreviews = new Requests<FacePreviewReply>();
  readonly #measurements = new Requests<Measurement>();
  #revision: { number: number; lifetime: AbortController } | undefined;
  #shownNumber: number | undefined;
  #ended = false;
  #lastWrite: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly worker: DesignWorker,
    tell: (note: WorkerNote) => void,
    fail: () => void,
  ) {
    worker.addEventListener("message", ({ data }: MessageEvent<FromWorker>) => {
      switch (data.type) {
        case "face-repair-drawn":
          return this.#repairs.answer(data.id, data.drawing);
        case "solid-preview-drawn":
          return this.#previews.answer(data.id, data.drawing);
        case "after-step-drawn":
          return this.#historyDrawings.answer(data.id, data.drawing);
        case "cut-preview-drawn":
          return this.#cutPreviews.answer(data.id, readCutPreview(data.preview));
        case "extrude-face-result":
          return this.#facePreviews.answer(data.id, data.result);
        case "measured":
          return this.#measurements.answer(data.id, readMeasurement(data.measurement));
        case "exported":
          return this.#exports.answer(data.id, data.exported);
        case "packed":
          this.#files.answer(data.id, data.file);
          break;
        case "answer":
          this.#changes.answer(data.id, data.outcome);
      }
      this.#observeRevision(data);
      tell(data);
    });
    worker.addEventListener("error", fail);
  }

  get isChanging() {
    return this.#changes.isWaiting;
  }

  /** Keep the lease alongside the transport that controls this generation. */
  operationRevision(shown: Shown, readOnly: boolean) {
    const { number } = shown.state;
    if (readOnly || this.#ended || this.isChanging || this.#shownNumber !== number) return undefined;
    this.#revision ??= { number, lifetime: new AbortController() };
    return { number, signal: this.#revision.lifetime.signal };
  }

  invalidateOperation() {
    const old = this.#revision;
    this.#revision = undefined;
    old?.lifetime.abort();
  }

  #observeRevision(note: WorkerNote) {
    if (note.type !== "shown") return;
    const { state, view, unavailable } = note.shown;
    this.#shownNumber = !unavailable && view?.number === state.number ? state.number : undefined;
    if (this.#revision?.number !== this.#shownNumber) this.invalidateOperation();
  }

  send = (message: ToWorker) => this.worker.postMessage(message);

  change(message: (id: number) => ChangeRequest) {
    return this.#changes.ask((id) => {
      this.invalidateOperation();
      this.send(message(id));
    });
  }

  pack() {
    return this.#files.ask((id) => this.send({ type: "pack", id }));
  }

  export(request: ExportRequest) {
    return this.#exports.ask((id) => this.send({ type: "export", id, ...request }));
  }

  prepareFaceRepair(seen: number) {
    return this.#repairs.ask((id) => this.send({ type: "prepare-face-repair", id, seen }));
  }

  previewSolid(seen: number, request: SolidPreview) {
    return this.#previews.ask((id) => this.send({ type: "preview-solid", id, seen, request }));
  }

  drawAfterStep(seen: number, step: string) {
    this.#historyDrawings.drop();
    return this.#historyDrawings.ask((id) => this.send({ type: "draw-after-step", id, seen, step }));
  }

  extrudeFace(seen: number, request: FacePreviewRequest) {
    return this.#facePreviews.ask((id) => this.send({ type: "extrude-face", id, seen, request }));
  }

  async previewCut(seen: number, input: CutInput, editing?: string) {
    this.#cutPreviews.drop();
    try {
      return await this.#cutPreviews.ask((id) => this.send({ type: "preview-cut", id, seen, input, editing }));
    } catch {
      // A request that could not be posted cannot answer.
      this.#cutPreviews.drop();
      return undefined;
    }
  }

  async measure(seen: number, picks: readonly ViewPart[], isShown: () => boolean) {
    this.#measurements.drop();
    if (!isShown()) return undefined;
    try {
      const measurement = await this.#measurements.ask((id) => this.send({ type: "measure", id, seen, picks }));
      return isShown() ? measurement : undefined;
    } catch {
      // A request that could not be posted has no reply to wait for.
      this.#measurements.drop();
      return undefined;
    }
  }

  finish(end: () => void) {
    this.send({ type: "close" });
    this.#dropAnswers();
    this.#lastWrite = setTimeout(end, LAST_WRITE);
  }

  #dropAnswers() {
    this.#ended = true;
    this.invalidateOperation();
    this.#changes.drop();
    this.#files.drop();
    this.#exports.drop();
    this.#repairs.drop();
    this.#previews.drop();
    this.#historyDrawings.drop();
    this.#cutPreviews.drop();
    this.#facePreviews.drop();
    this.#measurements.drop();
  }

  end() {
    clearTimeout(this.#lastWrite);
    this.worker.terminate();
    this.#dropAnswers();
  }
}
