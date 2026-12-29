import {
  type LabelTag,
  OcctError,
  OcctErrorCode,
  type OcctKernel,
  type ShapeHandle,
  type XCAFDocument,
} from "occt-wasm";

export const STEP_LIMITS = {
  // The exchange text and assembly tree coexist in one browser worker.
  bytes: 64 * 1024 * 1024,
  solids: 1_000,
  faces: 100_000,
  edges: 500_000,
  vertices: 500_000,
  occurrences: 10_000,
  depth: 32,
};
export type StepLimits = Partial<typeof STEP_LIMITS>;

export interface StepVisitor {
  /** Optional inspection of the entire unplaced part, including non-solid geometry. Handles cannot escape the call. */
  readonly part?: (shape: ShapeHandle, name: string | null) => void;
  /** Consume a placed solid in millimetres. Return false to refuse it. Handles cannot escape the call. */
  readonly solid: (shape: ShapeHandle, name: string | null, number: number) => boolean;
}

export type StepAssembly = "ready" | "damaged" | "no-solids";

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

// XCAF has a row-major 3 by 4 transform for each assembly occurrence. Apply the child's placement first.
function compose(parent: readonly number[], child: readonly number[]) {
  return parent.map((_, i) => {
    const column = i % 4;
    const row = i - column;
    let value = column === 3 ? (parent[i] ?? 0) : 0;
    for (let k = 0; k < 3; k++) value += (parent[row + k] ?? 0) * (child[k * 4 + column] ?? 0);
    return value;
  });
}

export class InvalidSolid extends Error {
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
  count = 0;
  readonly #left: typeof STEP_LIMITS;

  constructor(
    private readonly kernel: OcctKernel,
    private readonly doc: XCAFDocument,
    private readonly visitor: StepVisitor,
    limits: StepLimits,
    private readonly taken?: ShapeHandle[],
  ) {
    this.#left = { ...STEP_LIMITS, ...limits };
  }

  visit(label: LabelTag, parent = identity, depth = 0) {
    if (depth > this.#left.depth || --this.#left.occurrences < 0) throw new RangeError();
    const target = this.doc.getReferredLabel(label);
    const matrix = target === null ? parent : compose(parent, this.doc.getLocation(label));
    this.#visitPrototype(target ?? label, target === null ? undefined : label, matrix, depth);
  }

  #visitPrototype(prototype: LabelTag, instance: LabelTag | undefined, matrix: number[], depth: number) {
    const { isAssembly, name, shapeHandle } = this.doc.getLabelInfo(prototype);
    try {
      if (isAssembly) {
        for (const child of this.doc.getChildren(prototype)) this.visit(child, matrix, depth + 1);
      } else {
        const part = partName(instance === undefined ? "" : this.#instanceName(instance), name);
        if (shapeHandle === null) throw new InvalidSolid(part, this.count + 1);
        this.#part(shapeHandle, matrix, part);
      }
    } finally {
      if (shapeHandle !== null) this.kernel.release(shapeHandle);
    }
  }

  #instanceName(label: LabelTag) {
    const { name, shapeHandle } = this.doc.getLabelInfo(label);
    if (shapeHandle !== null) this.kernel.release(shapeHandle);
    return name.trim();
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

  #part(shape: ShapeHandle, matrix: number[], name: string | null) {
    this.#budget(shape);
    this.#temporary(() => this.visitor.part?.(shape, name));
    const solids = this.kernel.getSubShapes(shape, "solid");
    try {
      for (const solid of solids) this.#solid(solid, matrix, name);
    } finally {
      for (const solid of solids) this.kernel.release(solid);
    }
  }

  #solid(solid: ShapeHandle, matrix: number[], name: string | null) {
    const number = this.count + 1;
    let placed: ShapeHandle | undefined;
    try {
      const shape = this.kernel.transform(solid, matrix);
      placed = shape;
      if (!this.#temporary(() => this.visitor.solid(shape, name, number))) throw new InvalidSolid(name, number);
      if (this.taken) {
        this.taken.push(shape);
        placed = undefined;
      }
      this.count = number;
    } catch (error) {
      if (error instanceof OcctError && error.code !== OcctErrorCode.OutOfMemory) throw new InvalidSolid(name, number);
      throw error;
    } finally {
      if (placed !== undefined) this.kernel.release(placed);
    }
  }

  #temporary<T>(work: () => T) {
    const mark = this.kernel.checkpoint();
    try {
      return work();
    } finally {
      this.kernel.releaseSince(mark);
    }
  }
}

export function visitStepSolids(
  kernel: OcctKernel,
  text: string,
  limits: StepLimits,
  visitor: StepVisitor,
  taken?: ShapeHandle[],
): StepAssembly {
  using doc = kernel.importXCAFFromSTEP(text);
  const roots = doc.getRoots();
  if (!roots.length) return "damaged";
  const assembly = new Assembly(kernel, doc, visitor, limits, taken);
  for (const label of roots) assembly.visit(label);
  return assembly.count ? "ready" : "no-solids";
}
