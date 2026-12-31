import type { BuildItem } from "@prism3d/shared/three-mf";
import type { Geometry, Transform } from "@prism3d/shared/viewport";
import type { Project } from "../import/plates";
import type { Point } from "../import/settings";
import type { PartRef } from "./part-membership";
import type { Model } from "./read-model";

const ZERO: Point = [0, 0];

export type Occurrence = {
  readonly ref: PartRef;
  readonly name: string | null;
  readonly origin: Point | null;
  readonly printable: boolean;
  readonly correction?: Transform;
} & (
  | { readonly kind: "3mf"; readonly item: BuildItem }
  | { readonly kind: "mesh"; readonly id: string; readonly mesh: Geometry }
);

export function plateOrigin(model: Model, number: number | null): Point | null {
  if (number === null) return ZERO;
  if (model.format === "3mf") return model.project.plates.find((plate) => plate.number === number)?.origin ?? null;
  return number === 1 ? ZERO : null;
}

function assembly(project: Project, ref: PartRef, origin: Point | null, item: BuildItem): Occurrence {
  return {
    kind: "3mf",
    ref,
    origin,
    item,
    name: project.objects.get(item.id)?.name ?? item.name,
    printable: item.printable,
  };
}

function body(model: Exclude<Model, { format: "3mf" }>, name: string, ref: PartRef): Occurrence | undefined {
  const { index } = ref;
  if (model.format === "stl") {
    if (index === 0) {
      return {
        kind: "mesh",
        id: "stl:0",
        ref,
        origin: ZERO,
        name,
        printable: true,
        mesh: { points: model.mesh.points },
      };
    }
    return undefined;
  }
  const item = model.bodies[index];
  if (item) {
    const id = "id" in item ? `cad:${item.id}` : `step:${index}`;
    return { kind: "mesh", id, ref, origin: ZERO, name: item.name, printable: true, mesh: item.mesh };
  }
  return undefined;
}

function* originalAssemblies(project: Project, source: number, plate: number, offset: number) {
  const selected = project.plates.find((entry) => entry.number === plate);
  if (!selected) return;
  for (let position = offset; position < selected.items.length; position++) {
    const item = selected.items[position];
    if (item) yield assembly(project, { source, plate, index: item.index }, selected.origin, item);
  }
}

export function* originalParts(model: Model, source: number, plate: number | null, name: string, offset = 0) {
  if (plate === null) return;
  if (model.format === "3mf") {
    yield* originalAssemblies(model.project, source, plate, offset);
    return;
  }
  if (plate !== 1) return;
  const count = model.format === "stl" ? 1 : model.bodies.length;
  for (let index = offset; index < count; index++) {
    const part = body(model, name, { source, plate, index });
    if (part) yield part;
  }
}

// A mesh warning belongs to a document and leaf, not necessarily the build object.
function warningTargets(warnings: Project["warnings"]) {
  const meshes = new Set<string>();
  const modifiers = new Set<number>();
  for (const row of warnings) {
    if (row.kind === "paint" || row.kind === "collapsed") meshes.add(`${row.path}:${row.object}`);
    if (row.kind === "modifier" && row.object !== null) modifiers.add(row.object);
  }
  return { meshes, modifiers };
}

function markedAssemblies({ source, warnings }: Project) {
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

/** Keep the exact bytes and parsed records together. An index points into those immutable records. */
export class PartSource {
  readonly #plates = new Map<number, { readonly number: number; readonly origin: Point | null }>();
  readonly marked: ReadonlySet<number>;

  constructor(
    readonly id: number,
    readonly name: string,
    readonly file: Blob,
    readonly model: Model,
  ) {
    if (model.format === "3mf") {
      for (const plate of model.project.plates) {
        for (const item of plate.items) this.#plates.set(item.index, plate);
      }
    }
    this.marked =
      model.format === "3mf"
        ? markedAssemblies(model.project)
        : model.format === "step"
          ? model.marked
          : new Set(model.format === "stl" && model.warnings.length ? [0] : []);
  }

  on(plate: number | null, offset = 0) {
    return originalParts(this.model, this.id, plate, this.name, offset);
  }

  resolve(ref: PartRef): Occurrence | undefined {
    const { model } = this;
    if (ref.source !== this.id) return undefined;
    if (model.format !== "3mf") return ref.plate === 1 ? body(model, this.name, ref) : undefined;
    const selected = this.#plates.get(ref.index);
    const item = model.project.source.items[ref.index];
    if (selected?.number === ref.plate && item) return assembly(model.project, ref, selected.origin, item);
    return undefined;
  }

  *occurrences() {
    const plates = this.model.format === "3mf" ? this.model.project.plates.map(({ number }) => number) : [1];
    for (const number of plates) {
      for (const part of this.on(number)) yield part;
    }
  }
}
