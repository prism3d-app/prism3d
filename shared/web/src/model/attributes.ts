import type { QualifiedTag } from "sax";
import { FACE_VALUE_LENGTH, LimitError } from "./limit";
import { expandedName } from "./xml";

// Allow four different markings on every face of a two-million-triangle mesh. Store one column per
// attribute, not a JS object per face. Two uint32s per value plus the UTF-8 payload gives a finite byte cost.
export const FACE_LIMITS = { columns: 32_768, values: 8_000_000, bytes: 64 * 1024 * 1024 };
export type FaceBudget = typeof FACE_LIMITS;
const encode = new TextEncoder();

/** Pairs of triangle number and source text, in retained triangle order. */
export interface FaceValues extends Iterable<readonly [number, string]> {
  readonly namespace: string;
  /** The first source spelling, for notices. */
  readonly name: string;
}

class Column implements FaceValues {
  constructor(
    readonly name: string,
    readonly namespace: string,
  ) {}

  #rows = new Uint32Array(32);
  #data = new Uint8Array(32);
  #used = 0;
  #length = 0;

  append(face: number, text: string, budget: FaceBudget, path: string) {
    if (--budget.values < 0 || text.length > Math.min(FACE_VALUE_LENGTH, budget.bytes))
      throw new LimitError(path, "paint");
    if (this.#used === this.#rows.length) {
      const rows = new Uint32Array(this.#used * 2);
      rows.set(this.#rows);
      this.#rows = rows;
    }
    let result = encode.encodeInto(text, this.#data.subarray(this.#length));
    if (result.read !== text.length) {
      const data = new Uint8Array(Math.max(this.#length + text.length * 3, this.#data.length * 2));
      data.set(this.#data);
      this.#data = data;
      result = encode.encodeInto(text, this.#data.subarray(this.#length));
    }
    this.#length += result.written;
    budget.bytes -= result.written;
    if (budget.bytes < 0) throw new LimitError(path, "paint");
    this.#rows[this.#used++] = face;
    this.#rows[this.#used++] = this.#length;
  }

  *[Symbol.iterator]() {
    const decoder = new TextDecoder();
    let offset = 0;
    for (let i = 0; i < this.#used; i += 2) {
      const end = this.#rows[i + 1] ?? 0;
      yield [this.#rows[i] ?? 0, decoder.decode(this.#data.subarray(offset, end))] as const;
      offset = end;
    }
  }
}

export function faceAttributes(path: string, budget: FaceBudget) {
  const columns = new Map<string, Column>();
  // Avoid concatenating a potentially long namespace URI for every painted triangle.
  const namespaces = new Map<string, Map<string, Column>>();
  function create(name: string, uri: string, local: string) {
    budget.bytes -= encode.encode(name).length + encode.encode(uri).length;
    if (--budget.columns < 0 || budget.bytes < 0) throw new LimitError(path, "paint");
    const column = new Column(name, uri);
    columns.set(expandedName(uri, local), column);
    const byLocal = namespaces.get(uri) ?? new Map<string, Column>();
    byLocal.set(local, column);
    namespaces.set(uri, byLocal);
    return column;
  }
  return {
    columns,
    append(tag: QualifiedTag, index: number) {
      for (const { name, value, uri, local } of Object.values(tag.attributes)) {
        if (name === "v1" || name === "v2" || name === "v3") continue;
        if (name === "xmlns" || name.startsWith("xmlns:")) continue;
        const column = namespaces.get(uri)?.get(local) ?? create(name, uri, local);
        column.append(index, value, budget, path);
      }
    },
  };
}
