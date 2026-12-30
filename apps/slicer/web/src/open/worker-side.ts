import { ArchiveError } from "@prism3d/shared/archive";
import type { Project } from "../import/plates";
import type { EditorPlateId } from "./editor-document";
import { isNote } from "./notice-kind";
import type { Input, Issue, Projection } from "./plate-input";
import { snapshot } from "./plate-snapshot";
import { prepareStl } from "./prepare-stl";
import { prepareThreeMf } from "./prepare-three-mf";
import type { PreparedPlate } from "./prepared-plate";
import { type PlatePreview, previewPlate, type SourceSettings, sourceSettings } from "./preview";
import { type Model, type Refused, readModel } from "./read-model";

export type ToWorker =
  | { readonly type: "open"; readonly name: string; readonly file: Blob; readonly kernelBase?: string }
  | { readonly type: "items"; readonly id: number; readonly plate: number; readonly offset: number }
  | { readonly type: "preview"; readonly id: number; readonly plate: number | null }
  | {
      readonly type: "snapshot";
      readonly id: number;
      readonly plate: number;
      readonly editorPlate: EditorPlateId;
      readonly plan: Projection;
    }
  | { readonly type: "prepare-plate"; readonly id: number; readonly plate: number }
  | { readonly type: "warnings"; readonly id: number; readonly offset: number };

interface Plate {
  readonly number: number;
  readonly name: string | null;
  readonly items: number;
  readonly outside: number;
}

export interface Item {
  readonly index: number;
  readonly name: string | null;
  readonly printable: boolean;
  readonly warning?: true;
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
    };
export type FromWorker =
  | { readonly type: "opened"; readonly result: Opened }
  | { readonly type: "items"; readonly id: number; readonly rows: readonly Item[] }
  | { readonly type: "preview"; readonly id: number; readonly result: PlatePreview; readonly settings: SourceSettings }
  | { readonly type: "prepare-plate"; readonly id: number; readonly result: PreparedPlate }
  | { readonly type: "snapshot"; readonly id: number; readonly result: Input | Issue }
  | { readonly type: "warnings"; readonly id: number; readonly rows: readonly Notice[] };

// One screenful plus room to scroll. Never clone thousands of names just to show a count.
const PAGE = 100;
const LABEL_LENGTH = 256;
const label = (text: string | null) => text?.slice(0, LABEL_LENGTH) ?? null;

function notice(row: Notice): Notice {
  if (row.kind === "step") return { ...row, name: label(row.name) };
  if (row.kind === "settings") return { ...row, key: label(row.key) };
  if (row.kind === "feature") return { ...row, feature: row.feature.slice(0, LABEL_LENGTH) };
  if (row.kind === "paint") return { ...row, attribute: row.attribute.slice(0, LABEL_LENGTH) };
  return row;
}

function summary(model: Model): Opened {
  const { format, warnings } = model;
  const plates =
    format === "3mf"
      ? model.project.plates.map((p) => ({
          number: p.number,
          name: label(p.name),
          items: p.items.length,
          outside: p.outside.length,
        }))
      : [{ number: 1, name: null, items: format === "stl" ? 1 : model.bodies.length, outside: 0 }];
  // STEP emits warnings before notes. Other readers only report warnings.
  const notes = warnings.filter(isNote).length;
  return { status: "ready", format, plates, warnings: warnings.length - notes, notes };
}

function markedItems(model: Model) {
  if (model.format === "step") return model.marked;
  if (model.format === "3mf") return markedBuildItems(model.project);
  return new Set(model.format === "stl" && model.warnings.length ? [0] : []);
}

function warningTargets(warnings: Project["warnings"]) {
  // A mesh warning belongs to a particular document and leaf, not necessarily the build object.
  const meshes = new Set<string>();
  const modifiers = new Set<number>();
  for (const row of warnings) {
    if (row.kind === "paint" || row.kind === "collapsed") meshes.add(`${row.path}:${row.object}`);
    if (row.kind === "modifier" && row.object !== null) modifiers.add(row.object);
  }
  return { meshes, modifiers };
}

function markedBuildItems({ source, warnings }: Project) {
  const { meshes, modifiers } = warningTargets(warnings);
  const marked = new Set<number>();
  for (const item of source.items) {
    if (
      modifiers.has(item.id) ||
      item.parts.some((part) => meshes.has(`${source.paths.get(part.document)}:${part.id}`))
    ) {
      marked.add(item.index);
    }
  }
  return marked;
}

function items(model: Model, name: string, plate: number, offset: number): Item[] {
  if (model.format === "3mf") {
    const { project } = model;
    const selected = project.plates.find((p) => p.number === plate);
    return (
      selected?.items.slice(offset, offset + PAGE).map((item) => ({
        index: item.index,
        name: label(project.objects.get(item.id)?.name ?? item.name),
        printable: item.printable,
      })) ?? []
    );
  }
  if (plate !== 1) return [];
  if (model.format === "stl") return offset ? [] : [{ index: 0, name: label(name), printable: true }];
  return model.bodies.slice(offset, offset + PAGE).map((body, i) => ({
    index: offset + i,
    name: label(body.name),
    printable: true,
  }));
}

function prepare(model: Model, file: Blob | null, plate: number): PreparedPlate | Promise<PreparedPlate> {
  if (model.format === "3mf" && file) return prepareThreeMf(model.project, file, plate);
  if (plate !== 1) return { status: "unavailable" };
  if (model.format === "stl" && file) return prepareStl(model, file);
  return { status: "unsupported" };
}

/** A worker lives for exactly one file. Closing or replacing it terminates even a synchronous parser. */
export class WorkerSide {
  #opened: { name: string; model: Model; file: Blob | null; marked: ReadonlySet<number> } | undefined;
  #preparing = false;

  constructor(private readonly send: (message: FromWorker, transfer?: Transferable[]) => void) {}

  async #open({ name, file, kernelBase }: Extract<ToWorker, { type: "open" }>) {
    const result = await readModel(name, file, kernelBase);
    if (result.status !== "ready") return this.send({ type: "opened", result });
    const { model } = result;
    const source = model.format === "3mf" || model.format === "stl" ? file : null;
    this.#opened = { name, file: source, model, marked: markedItems(model) };
    this.send({ type: "opened", result: summary(model) });
  }

  async receive(message: ToWorker) {
    if (message.type === "open") return this.#open(message);
    if (!this.#opened) throw new Error("No model is open");
    const { name, model, file, marked } = this.#opened;
    if (message.type === "preview") return this.#preview(model, message);
    if (message.type === "prepare-plate" || message.type === "snapshot") return this.#prepare(model, file, message);
    const { type, id, offset } = message;
    if (type === "items") {
      const rows = items(model, name, message.plate, offset).map(
        (row): Item => (marked.has(row.index) ? { ...row, warning: true } : row),
      );
      return this.send({ type, id, rows });
    }
    this.send({ type, id, rows: model.warnings.slice(offset, offset + PAGE).map(notice) });
  }

  async #prepare(model: Model, file: Blob | null, message: Extract<ToWorker, { type: "prepare-plate" | "snapshot" }>) {
    const { type, id, plate } = message;
    const refuse = (status: "unavailable" | "too-large") => {
      if (type === "snapshot") this.send({ type, id, result: status });
      else this.send({ type, id, result: { status } });
    };
    // Requests may overlap while reading or writing a ZIP. Keep only one preparation's buffers in flight.
    if (this.#preparing) return refuse("unavailable");
    this.#preparing = true;
    try {
      if (type === "prepare-plate") return this.send({ type, id, result: await prepare(model, file, plate) });
      const result = await snapshot(model, file, plate, message.editorPlate, message.plan);
      const transfer = typeof result === "string" ? [] : Array.from(result.meshes.values(), (mesh) => mesh.buffer);
      this.send({ type, id, result }, transfer);
    } catch (error) {
      const limited = error instanceof RangeError || (error instanceof ArchiveError && error.reason === "too-large");
      refuse(limited ? "too-large" : "unavailable");
    } finally {
      this.#preparing = false;
    }
  }

  #preview(model: Model, { id, plate }: Extract<ToWorker, { type: "preview" }>) {
    const settings = sourceSettings(model);
    try {
      this.send({ type: "preview", id, result: previewPlate(model, plate), settings });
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
