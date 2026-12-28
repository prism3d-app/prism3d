/** STL has no unit or vertex table. Each group of nine coordinates is one facet, in file order. */
type ReadStl =
  | {
      readonly status: "ready";
      readonly points: Float32Array;
      readonly hasAttributes: boolean;
      readonly skipped: number;
    }
  | { readonly status: "damaged" | "too-large" };

// Keep the same coordinate and line bounds as the Library mesh preview.
const MAX_COORDINATE = 10_000_000;
const MAX_LINE = 4096;
const HEADER = 84;
const RECORD = 50;

export function hasArea(data: Float32Array, i: number) {
  const [x = 0, y = 0, z = 0, x1 = 0, y1 = 0, z1 = 0, x2 = 0, y2 = 0, z2 = 0] = data.subarray(i, i + 9);
  const [ax, ay, az] = [x1 - x, y1 - y, z1 - z];
  const [bx, by, bz] = [x2 - x, y2 - y, z2 - z];
  return ax * by !== ay * bx || ay * bz !== az * by || az * bx !== ax * bz;
}

/** Compact in place. Repeated or rounded vertices can leave a few collapsed facets in an otherwise usable part. */
function finish(points: Float32Array, count: number, hasAttributes: boolean): ReadStl {
  let used = 0;
  for (let at = 0; at < count * 9; at += 9) {
    if (!hasArea(points, at)) continue;
    if (used !== at) points.copyWithin(used, at, at + 9);
    used += 9;
  }
  if (!used) return { status: "damaged" };
  return { status: "ready", points: points.subarray(0, used), hasAttributes, skipped: count - used / 9 };
}

function binary(view: DataView, count: number, limit: number): ReadStl {
  if (count > limit) return { status: "too-large" };
  const points = new Float32Array(count * 9);
  let hasAttributes = false;
  for (let i = 0; i < count; i++) {
    const at = HEADER + i * RECORD;
    // Ignore the stored normal: only the winding of the three corners matters.
    for (let field = 0; field < 9; field++) {
      const value = view.getFloat32(at + 12 + field * 4, true);
      if (!(Math.abs(value) <= MAX_COORDINATE)) return { status: "damaged" };
      points[i * 9 + field] = value;
    }
    // Several writers use this word for incompatible color encodings.
    if (view.getUint16(at + 48, true)) hasAttributes = true;
  }
  return finish(points, count, hasAttributes);
}

function vertex(fields: string[]) {
  if (fields.length !== 4 || fields[0] !== "vertex") return null;
  const numbers = fields
    .slice(1)
    .map((word) => (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(word) ? Number(word) : Number.NaN));
  return numbers.every((value) => Math.abs(value) <= MAX_COORDINATE) ? numbers : null;
}

function vertices(next: () => string[], points: Float32Array, at: number) {
  if (at + 9 > points.length) return false;
  for (let i = 0; i < 3; i++) {
    const xyz = vertex(next());
    if (!xyz) return false;
    points.set(xyz, at + i * 3);
  }
  return true;
}

function asciiFacet(line: string[], next: () => string[], points: Float32Array, at: number) {
  if (line[0] !== "facet" || line[1] !== "normal" || line.length !== 5) return false;
  if (next().join(" ") !== "outer loop" || !vertices(next, points, at)) return false;
  return next().join(" ") === "endloop" && next().join(" ") === "endfacet";
}

function records(text: string) {
  const lines = text.matchAll(/[^\r\n]+/g);
  let oversized = false;
  function next(): string[] {
    for (const [line] of lines) {
      if (line.length > MAX_LINE) {
        oversized = true;
        return [""];
      }
      const record = line.trim();
      if (record) return record.split(/\s+/);
    }
    return [];
  }
  return { next, failure: (): ReadStl => ({ status: oversized ? "too-large" : "damaged" }) };
}

function ascii(text: string, limit: number): ReadStl {
  const { next, failure } = records(text);
  // Even a minimal facet takes more than 64 bytes. Bound the allocation by both inputs.
  const points = new Float32Array(Math.min(limit, Math.floor(text.length / 64)) * 9);
  let count = 0;
  for (let block = next(); block.length; block = next()) {
    if (block[0] !== "solid") return failure();
    for (let line = next(); line[0] !== "endsolid"; line = next()) {
      if (line[0] === "facet" && count === limit) return { status: "too-large" };
      if (!asciiFacet(line, next, points, count * 9)) return failure();
      count++;
    }
  }
  return finish(points, count, false);
}

/** Callers bound the input bytes before reading them. A binary header can also start with "solid". */
export function readStl(bytes: Uint8Array, maxTriangles: number): ReadStl {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= HEADER) {
    const count = view.getUint32(80, true);
    if (count * RECORD + HEADER <= bytes.length) return binary(view, count, maxTriangles);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (error instanceof RangeError) throw error;
    return { status: "damaged" };
  }
  if (/(?![\r\n\t])\p{Cc}/u.test(text)) return { status: "damaged" };
  return ascii(text, maxTriangles);
}
