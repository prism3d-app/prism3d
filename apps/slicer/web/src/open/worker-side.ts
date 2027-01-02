import { ArchiveError } from "@prism3d/shared/archive";
import type { ForeignSettings } from "../import/foreign";
import type { PrintVolume } from "../physical-target/catalog";
import { type ArrangeProposal, type FillProposal, projectArrangement, projectFill } from "./arrange-projection";
import type { DocumentSnapshot } from "./editor-document";
import { label, notice, PAGE, summary } from "./model-summary";
import type { PartMembership, PartRef } from "./part-membership";
import { projectParts } from "./part-projection";
import type { Input, Issue } from "./plate-input";
import { type SnapshotRequest, snapshot } from "./plate-snapshot";
import { prepareStl } from "./prepare-stl";
import { prepareThreeMf } from "./prepare-three-mf";
import type { PreparedPlate } from "./prepared-plate";
import { type PlatePreview, previewPlate, type SourceSettings, sourceSettings } from "./preview";
import { type Model, type Refused, readModel } from "./read-model";
import { type Occurrence, PartSource, plateOrigin } from "./source-parts";
import { type LoadedParts, type LoadParts, StagedParts } from "./staged-parts";
import { type OrientProposal, projectOrients, projectTurns, type TurnProposal } from "./turn-projection";
import { projectVolume, unverifiedFit, type VolumeFit } from "./volume-projection";
import { type WriteDocument, type WriteResult, writeEditable } from "./write-editable";

export type { LoadedParts } from "./staged-parts";
export type ToWorker =
  | { readonly type: "open"; readonly name: string; readonly file: Blob; readonly kernelBase?: string }
  | LoadParts
  | { readonly type: "discard-parts"; readonly id: number; readonly source: number }
  | {
      readonly type: "items";
      readonly id: number;
      readonly plate: number | null;
      readonly offset: number;
      readonly membership?: PartMembership;
    }
  | ({ readonly type: "preview" } & PlateQuery)
  | ({ readonly type: "fit"; readonly volume: PrintVolume } & PlateQuery)
  | ({ readonly type: "turn" } & PlacementQuery)
  | ({ readonly type: "orient" } & PlacementQuery)
  | ({ readonly type: "arrange"; readonly volume: PrintVolume; readonly incoming?: true } & PlacementQuery)
  | ({ readonly type: "fill"; readonly volume: PrintVolume } & PlacementQuery)
  | ({ readonly type: "snapshot"; readonly id: number } & SnapshotRequest)
  | { readonly type: "prepare-plate"; readonly id: number; readonly plate: number }
  | ({ readonly type: "write-editable"; readonly id: number } & WriteDocument)
  | { readonly type: "warnings"; readonly id: number; readonly offset: number };

type PlateQuery = {
  readonly id: number;
  readonly plate: number | null;
  readonly membership?: PartMembership;
};
type PlacementQuery = PlateQuery & { readonly keys: readonly string[] };
interface Plate {
  readonly number: number;
  readonly name: string | null;
  readonly items: number;
  readonly outside: number;
  readonly acceptsParts?: false;
}
export interface Item {
  readonly index: number;
  readonly name: string | null;
  readonly printable: boolean;
  readonly warning?: true;
  readonly ref?: PartRef;
}

export type Notice = Model["warnings"][number];
export type Ready = Extract<Opened, { status: "ready" }>;
export type Opened =
  | Refused
  | { readonly status: "failed" | "capacity" }
  | {
      readonly status: "ready";
      readonly format: Model["format"];
      readonly plates: readonly Plate[];
      readonly warnings: number;
      readonly notes: number;
      readonly credit?: string;
      /** Foreign 3MF generator hint only. Never a distribution or build identity. */
      readonly application?: string;
      readonly foreign?: ForeignSettings;
      readonly document?: DocumentSnapshot;
    };
export type FromWorker =
  | { readonly type: "opened"; readonly result: Opened }
  | { readonly type: "load-parts"; readonly id: number; readonly result: LoadedParts }
  | { readonly type: "discard-parts"; readonly id: number }
  | { readonly type: "items"; readonly id: number; readonly rows: readonly Item[] }
  | { readonly type: "preview"; readonly id: number; readonly result: PlatePreview; readonly settings: SourceSettings }
  | { readonly type: "fit"; readonly id: number; readonly result: VolumeFit }
  | { readonly type: "turn"; readonly id: number; readonly result: TurnProposal | undefined }
  | { readonly type: "orient"; readonly id: number; readonly result: OrientProposal | undefined }
  | { readonly type: "arrange"; readonly id: number; readonly result: ArrangeProposal | undefined }
  | { readonly type: "fill"; readonly id: number; readonly result: FillProposal | undefined }
  | { readonly type: "prepare-plate"; readonly id: number; readonly result: PreparedPlate }
  | { readonly type: "snapshot"; readonly id: number; readonly result: Input | Issue }
  | { readonly type: "write-editable"; readonly id: number; readonly result: WriteResult }
  | { readonly type: "warnings"; readonly id: number; readonly rows: readonly Notice[] };

function prepare(model: Model, file: Blob, plate: number): PreparedPlate | Promise<PreparedPlate> {
  if (model.format === "3mf") return prepareThreeMf(model.project, file, plate);
  if (plate !== 1) return { status: "unavailable" };
  if (model.format === "stl") return prepareStl(model, file);
  return { status: "unsupported" };
}

function* pageParts(parts: Iterable<Occurrence>, offset: number) {
  let position = 0;
  for (const part of parts) {
    if (position >= offset + PAGE) break;
    if (position++ >= offset) yield part;
  }
}

/** One worker owns the primary and its staged sources. Closing it terminates even a synchronous parser. */
export class WorkerSide {
  #opened: PartSource | undefined;
  readonly #staged = new StagedParts();

  constructor(private readonly send: (message: FromWorker, transfer?: Transferable[]) => void) {}

  async #open({ name, file, kernelBase }: Extract<ToWorker, { type: "open" }>) {
    const result = await readModel(name, file, kernelBase);
    if (result.status !== "ready") return this.send({ type: "opened", result });
    const { model } = result;
    this.#opened = new PartSource(0, name, file, model);
    this.send({ type: "opened", result: summary(model) });
  }

  async receive(message: ToWorker) {
    if (message.type === "open") return this.#open(message);
    const primary = this.#opened;
    if (!primary) throw new Error("No model is open");
    const { model } = primary;
    const { type, id } = message;
    if (type === "load-parts") return this.send({ type, id, result: await this.#staged.load(message) });
    if (type === "discard-parts") {
      this.#staged.discard(message.source);
      return this.send({ type, id });
    }
    if (type === "preview") return this.#preview(primary, message);
    if (type === "fit") return this.send({ type, id, result: this.#fit(primary, message) });
    if (type === "turn") return this.send({ type, id, result: this.#scan(primary, message, projectTurns) });
    if (type === "orient") return this.send({ type, id, result: this.#scan(primary, message, projectOrients) });
    if (type === "fill")
      return this.send({
        type,
        id,
        result: this.#scan(primary, message, (parts, keys) => projectFill(parts, keys, message.volume)),
      });
    if (type === "arrange")
      return this.send({
        type,
        id,
        result: this.#scan(primary, message, (parts, keys) =>
          projectArrangement(parts, keys, message.volume, message.incoming),
        ),
      });
    if (type === "write-editable") {
      return this.send({ type, id, result: await writeEditable(primary, (source) => this.#source(source), message) });
    }
    if (type === "prepare-plate" || type === "snapshot") return this.#prepare(primary, message);
    const { offset } = message;
    if (type === "items") return this.send({ type, id, rows: this.#items(primary, message) });
    this.send({ type, id, rows: model.warnings.slice(offset, offset + PAGE).map(notice) });
  }

  #source(id: number) {
    return id === 0 ? this.#opened : this.#staged.get(id);
  }

  #projection(primary: PartSource, plate: number | null, membership: PartMembership) {
    return projectParts(primary, plate, membership, (ref) => this.#source(ref.source)?.resolve(ref));
  }

  #fit(primary: PartSource, { plate, membership, volume }: Extract<ToWorker, { type: "fit" }>) {
    if (!plateOrigin(primary.model, plate)) return unverifiedFit;
    const parts = membership === undefined ? primary.on(plate) : this.#projection(primary, plate, membership);
    return parts ? projectVolume(parts, volume) : unverifiedFit;
  }

  #scan<Result>(
    primary: PartSource,
    { plate, membership, keys }: PlacementQuery,
    project: (parts: Iterable<Occurrence>, keys: readonly string[]) => Result | undefined,
  ): Result | undefined {
    try {
      const parts = membership === undefined ? primary.on(plate) : this.#projection(primary, plate, membership);
      return parts ? project(parts, keys) : undefined;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return undefined;
    }
  }

  #items(primary: PartSource, { plate, offset, membership }: Extract<ToWorker, { type: "items" }>) {
    if (!Number.isSafeInteger(offset) || offset < 0) return [];
    const page =
      membership === undefined
        ? pageParts(primary.on(plate, offset), 0)
        : pageParts(this.#projection(primary, plate, membership) ?? [], offset);
    return Array.from(page, (part) => this.#item(part));
  }

  #item({ ref, origin, name, printable }: Occurrence): Item {
    return {
      index: ref.index,
      name: label(name),
      printable,
      ...(origin && { ref }),
      ...(this.#source(ref.source)?.marked.has(ref.index) && { warning: true }),
    };
  }

  async #prepare(primary: PartSource, message: Extract<ToWorker, { type: "prepare-plate" | "snapshot" }>) {
    const { model, file } = primary;
    const { type, id, plate } = message;
    const refuse = (status: "unavailable" | "too-large") => {
      if (type === "snapshot") this.send({ type, id, result: status });
      else this.send({ type, id, result: { status } });
    };
    try {
      if (type === "prepare-plate") return this.send({ type, id, result: await prepare(model, file, plate) });
      const result = await snapshot(primary, message);
      const transfer = typeof result === "string" ? [] : Array.from(result.meshes.values(), (mesh) => mesh.buffer);
      this.send({ type, id, result }, transfer);
    } catch (error) {
      const limited = error instanceof RangeError || (error instanceof ArchiveError && error.reason === "too-large");
      refuse(limited ? "too-large" : "unavailable");
    }
  }

  #preview(primary: PartSource, { id, plate, membership }: Extract<ToWorker, { type: "preview" }>) {
    const { model } = primary;
    const settings = sourceSettings(model);
    try {
      const parts = membership === undefined ? primary.on(plate) : this.#projection(primary, plate, membership);
      const result = parts ? previewPlate(model, plate, parts) : { status: "unavailable" as const };
      this.send({ type: "preview", id, result, settings });
    } catch (error) {
      // The model still opens if a separate copy of its draw buffers cannot be made.
      this.send({
        type: "preview",
        id,
        result: { status: error instanceof RangeError ? "too-large" : "unavailable" },
        settings,
      });
    }
  }
}
