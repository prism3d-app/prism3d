import type { QualifiedTag } from "sax";
import { LimitError } from "./limit";

// Allow four different markings on every face of a two-million-triangle mesh. Store one column per
// attribute, not a JS object per face. Two uint32s per value plus the UTF-8 payload gives a finite byte cost.
export const FACE_LIMITS = { columns: 32_768, values: 8_000_000, bytes: 64 * 1024 * 1024 };
export type FaceBudget = typeof FACE_LIMITS;
const encode = new TextEncoder();
// Nine levels of four-way splits: 262,144 leaves (up to four hex digits each) and 87,381 branch digits.
export const FACE_VALUE_LENGTH = 2 * 1024 * 1024;

/** Pairs of triangle number and source text, in retained triangle order. */
export type FaceValues = Iterable<readonly [number, string]>;

class Column implements FaceValues {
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
  function create(name: string) {
    budget.bytes -= encode.encode(name).length;
    if (--budget.columns < 0 || budget.bytes < 0) throw new LimitError(path, "paint");
    const column = new Column();
    columns.set(name, column);
    return column;
  }
  return {
    columns,
    append(tag: QualifiedTag, index: number) {
      for (const { name, value } of Object.values(tag.attributes)) {
        if (name === "v1" || name === "v2" || name === "v3") continue;
        const column = columns.get(name) ?? create(name);
        column.append(index, value, budget, path);
      }
    },
  };
}
