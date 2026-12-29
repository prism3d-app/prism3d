import {
  type LabelTag,
  OcctError,
  OcctErrorCode,
  type OcctKernel,
  type ShapeHandle,
  type XCAFDocument,
} from "occt-wasm";
import { unreadable } from "../archive";

const LIMITS = {
  // The exchange text and assembly tree coexist in one browser worker.
  bytes: 64 * 1024 * 1024,
  solids: 1_000,
  faces: 100_000,
  edges: 500_000,
  vertices: 500_000,
  occurrences: 10_000,
  depth: 32,
};
export type StepLimits = Partial<typeof LIMITS>;

type StepFailure =
  | { readonly status: "capacity" | "damaged" | "unsafe" | "unreadable" }
  | { readonly status: "invalid-solid"; readonly name: string | null; readonly number: number };

interface StepVisitor {
  /** Optional inspection of the entire unplaced part, including non-solid geometry. Handles cannot escape the call. */
  readonly part?: (shape: ShapeHandle, name: string | null) => void;
  /** Consume a placed solid in millimetres. Return false to refuse it. Handles cannot escape the call. */
  readonly solid: (shape: ShapeHandle, name: string | null, number: number) => boolean;
}

type StepAssembly = "ready" | "damaged" | "no-solids";

interface Exchange {
  readonly source: Uint8Array<ArrayBuffer>;
  /** The caller owns the kernel; the exchange owns all temporary handles. */
  visitSolids(kernel: OcctKernel, visitor: StepVisitor): StepAssembly;
}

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
  count = 0;
  readonly #left: typeof LIMITS;

  constructor(
    private readonly kernel: OcctKernel,
    private readonly doc: XCAFDocument,
    private readonly visitor: StepVisitor,
    limits: StepLimits,
  ) {
    this.#left = { ...LIMITS, ...limits };
  }

  visit(label: LabelTag, parent = identity, depth = 0) {
    if (depth > this.#left.depth || --this.#left.occurrences < 0) throw new RangeError();
    const mark = this.kernel.checkpoint();
    try {
      this.#instance(label, parent, depth);
    } finally {
      this.kernel.releaseSince(mark);
    }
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
    if (info.shapeHandle === null) throw new InvalidSolid(name, this.count + 1);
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

  #part(shape: ShapeHandle, matrix: number[], name: string | null) {
    this.#budget(shape);
    this.visitor.part?.(shape, name);
    for (const solid of this.kernel.getSubShapes(shape, "solid")) this.#solid(solid, matrix, name);
  }

  #solid(solid: ShapeHandle, matrix: number[], name: string | null) {
    const number = this.count + 1;
    const mark = this.kernel.checkpoint();
    try {
      const placed = this.kernel.transform(solid, matrix);
      if (!this.visitor.solid(placed, name, number)) throw new InvalidSolid(name, number);
      this.count = number;
    } catch (error) {
      if (error instanceof OcctError && error.code !== OcctErrorCode.OutOfMemory) throw new InvalidSolid(name, number);
      throw error;
    } finally {
      this.kernel.releaseSince(mark);
    }
  }
}

function visitStepSolids(kernel: OcctKernel, text: string, limits: StepLimits, visitor: StepVisitor): StepAssembly {
  const mark = kernel.checkpoint();
  try {
    using doc = kernel.importXCAFFromSTEP(text);
    const roots = doc.getRoots();
    if (!roots.length) return "damaged";
    const assembly = new Assembly(kernel, doc, visitor, limits);
    for (const label of roots) assembly.visit(label);
    return assembly.count ? "ready" : "no-solids";
  } finally {
    kernel.releaseSince(mark);
  }
}

function failure(error: unknown): StepFailure {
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

function decode(bytes: Uint8Array) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

function exchange(text: string) {
  let body = text.trimStart();
  while (body.startsWith("/*")) {
    const end = body.indexOf("*/", 2);
    if (end < 0) return null;
    body = body.slice(end + 2).trimStart();
  }
  const header = /^ISO-10303-21\s*;/.exec(body);
  if (!header) return null;
  let end = body.length;
  while (end > 0 && /[\s\0]/.test(body.charAt(end - 1))) end--;
  if (!body.endsWith("END-ISO-10303-21;", end)) return null;
  return `ISO-10303-21;${body.slice(header[0].length, end)}`;
}

/** Check the input before starting a kernel. Keep the original bytes separate from the normalized exchange text. */
export async function readStepExchange<T>(
  file: Blob,
  limits: StepLimits,
  read: (file: Exchange) => T | Promise<T>,
): Promise<T | StepFailure> {
  if (file.size > (limits.bytes ?? LIMITS.bytes)) return { status: "capacity" };
  try {
    const source = new Uint8Array(await file.arrayBuffer());
    const text = exchange(decode(source));
    if (!text) return { status: "damaged" };
    if (text.includes("\0") || hasReferences(text)) return { status: "unsafe" };
    return await read({ source, visitSolids: (kernel, visitor) => visitStepSolids(kernel, text, limits, visitor) });
  } catch (error) {
    return failure(error);
  }
}
