import { unreadable } from "@prism3d/shared/archive";
import { drawShape, startKernel } from "@prism3d/shared/cad/kernel";
import type { Mesh } from "@prism3d/shared/cad/result";
import {
  type LabelTag,
  OcctError,
  OcctErrorCode,
  type OcctKernel,
  type ShapeHandle,
  type XCAFDocument,
} from "occt-wasm";
import { closed } from "./closed";

const LIMITS = {
  // The exchange text, assembly tree and temporary triangulation coexist in one browser worker.
  bytes: 64 * 1024 * 1024,
  solids: 1_000,
  triangles: 2_000_000,
  points: 3_000_000,
  faces: 100_000,
  edges: 500_000,
  vertices: 500_000,
  occurrences: 10_000,
  depth: 32,
};
const TOLERANCE_MM = 0.02;
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

interface Body {
  readonly name: string | null;
  readonly mesh: Mesh;
}

interface Omitted {
  readonly kind: "step";
  readonly geometry: "surface" | "curve" | "point";
  readonly name: string | null;
  readonly count: number;
}

type Step =
  | {
      readonly status: "ready";
      readonly model: {
        readonly format: "step";
        readonly group: "file";
        readonly bodies: readonly Body[];
        readonly warnings: readonly Omitted[];
      };
    }
  | { readonly status: "capacity" | "damaged" | "unsafe" | "unreadable" | "no-solids" }
  | { readonly status: "invalid-solid"; readonly name: string | null; readonly number: number };

// XCAF has a row-major 3 by 4 transform for each assembly occurrence. Apply the child's placement first.
function compose(parent: number[], child: number[]) {
  return parent.map((_, i) => {
    const column = i % 4;
    const row = i - column;
    let value = column === 3 ? (parent[i] ?? 0) : 0;
    for (let k = 0; k < 3; k++) value += (parent[row + k] ?? 0) * (child[k * 4 + column] ?? 0);
    return value;
  });
}

class InvalidSolid extends Error {
  constructor(
    readonly label: string | null,
    readonly number: number,
  ) {
    super("Invalid solid");
  }
}

// XCAF synthesizes references like "=>[0:1:1:2]" for unnamed component occurrences.
// Keep the name of the part they refer to rather than showing that internal address.
function partName(instance: string, prototype: string) {
  const name = /^=>\[[\d:]+\]$/.test(instance) ? "" : instance;
  return (name || prototype.trim()).slice(0, 256) || null;
}

class Assembly {
  readonly bodies: Body[] = [];
  readonly warnings: Omitted[] = [];
  readonly #left = { ...LIMITS };

  constructor(
    private readonly kernel: OcctKernel,
    private readonly doc: XCAFDocument,
    limits: Partial<typeof LIMITS>,
  ) {
    Object.assign(this.#left, limits);
  }

  visit(label: LabelTag, parent = identity, depth = 0) {
    if (depth > this.#left.depth || --this.#left.occurrences < 0) throw new RangeError();
    const mark = this.kernel.checkpoint();
    this.#instance(label, parent, depth);
    this.kernel.releaseSince(mark);
  }

  #instance(label: LabelTag, parent: number[], depth: number) {
    const target = this.doc.getReferredLabel(label);
    const matrix = target === null ? parent : compose(parent, this.doc.getLocation(label));
    const info = this.doc.getLabelInfo(target ?? label);
    if (info.isAssembly) {
      for (const child of this.doc.getChildren(target ?? label)) this.visit(child, matrix, depth + 1);
      return;
    }
    const instance = target === null ? "" : this.doc.getLabelInfo(label).name.trim();
    const name = partName(instance, info.name);
    if (info.shapeHandle === null) throw new InvalidSolid(name, this.bodies.length + 1);
    this.#part(info.shapeHandle, matrix, name);
  }

  #budget(shape: ShapeHandle) {
    for (const [kind, budget] of [
      ["solid", "solids"],
      ["face", "faces"],
      ["edge", "edges"],
      ["vertex", "vertices"],
    ] as const) {
      this.#left[budget] -= this.kernel.subShapeCount(shape, kind);
      if (this.#left[budget] < 0) throw new RangeError();
    }
  }

  #omissions(shape: ShapeHandle, name: string | null) {
    for (const [sub, parent, geometry] of [
      ["face", "solid", "surface"],
      ["edge", "face", "curve"],
      ["vertex", "edge", "point"],
    ] as const) {
      const { offsets } = this.kernel.ancestorsIndexed(shape, sub, parent);
      let count = 0;
      for (let i = 1; i < offsets.length; i++) if (offsets[i] === offsets[i - 1]) count++;
      if (count) this.warnings.push({ kind: "step", geometry, count, name });
    }
  }

  #part(shape: ShapeHandle, matrix: number[], name: string | null) {
    const { kernel } = this;
    this.#budget(shape);
    this.#omissions(shape, name);
    for (const solid of kernel.getSubShapes(shape, "solid")) {
      const mark = kernel.checkpoint();
      this.#draw(solid, matrix, name);
      kernel.releaseSince(mark);
    }
  }

  #draw(solid: ShapeHandle, matrix: number[], name: string | null) {
    const invalid = new InvalidSolid(name, this.bodies.length + 1);
    try {
      const placed = this.kernel.transform(solid, matrix);
      this.bodies.push({ name, mesh: this.#mesh(placed, invalid) });
    } catch (error) {
      if (error instanceof OcctError && error.code !== OcctErrorCode.OutOfMemory) throw invalid;
      throw error;
    }
  }

  #mesh(placed: ShapeHandle, invalid: InvalidSolid) {
    const { kernel } = this;
    if (!kernel.isValid(placed) || !(kernel.getVolume(placed) > 0)) throw invalid;
    const { mesh, faces } = drawShape(kernel, placed, TOLERANCE_MM);
    this.#left.triangles -= mesh.triangles.length / 3;
    this.#left.points -= mesh.points.length / 3;
    if (this.#left.triangles < 0 || this.#left.points < 0) throw new RangeError();
    if (faces.length !== kernel.subShapeCount(placed, "face") || !closed(mesh)) throw invalid;
    return mesh;
  }
}

async function start() {
  const { default: wasm } = await import("occt-wasm/dist/occt-wasm.wasm?url&no-inline");
  return startKernel(new URL(wasm, import.meta.url));
}

function readAssembly(kernel: OcctKernel, text: string, limits: Partial<typeof LIMITS>): Step {
  using doc = kernel.importXCAFFromSTEP(text);
  const roots = doc.getRoots();
  if (!roots.length) return { status: "damaged" };
  const assembly = new Assembly(kernel, doc, limits);
  for (const label of roots) assembly.visit(label);
  const { bodies, warnings } = assembly;
  if (!bodies.length) return { status: "no-solids" };
  return { status: "ready", model: { format: "step", group: "file", bodies, warnings } };
}

function failure(error: unknown): Step {
  if (unreadable(error)) return { status: "unreadable" };
  if (error instanceof RangeError) return { status: "capacity" };
  if (error instanceof InvalidSolid) return { status: "invalid-solid", number: error.number, name: error.label };
  if (error instanceof OcctError) return { status: error.code === OcctErrorCode.OutOfMemory ? "capacity" : "damaged" };
  throw error;
}

// A REFERENCE section can point outside this exchange file. The same word in an authored
// part name or a comment isn't a section. STEP escapes a quote by doubling it.
function hasReferences(text: string) {
  const token = /'|\/\*|\bREFERENCE\b/gi;
  for (let found = token.exec(text); found; found = token.exec(text)) {
    const delimiter = found[0];
    if (delimiter.length > 2) return true;
    const end = delimiter === "'" ? "'" : "*/";
    const at = text.indexOf(end, token.lastIndex);
    if (at < 0) return true;
    token.lastIndex = at + end.length;
  }
  return false;
}

export async function readStep(file: Blob, load = start, limits: Partial<typeof LIMITS> = {}): Promise<Step> {
  if (file.size > (limits.bytes ?? LIMITS.bytes)) return { status: "capacity" };
  try {
    const text = (await file.text()).trim();
    if (!text.startsWith("ISO-10303-21;") || !text.endsWith("END-ISO-10303-21;")) return { status: "damaged" };
    if (text.includes("\0") || hasReferences(text)) return { status: "unsafe" };
    using kernel = await load();
    return readAssembly(kernel, text, limits);
  } catch (error) {
    return failure(error);
  }
}
