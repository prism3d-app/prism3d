/** STL has no unit or vertex table. Each group of nine coordinates is one facet, in file order. */
type ReadStl =
  | { readonly status: "ready"; readonly points: Float32Array; readonly hasAttributes: boolean }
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

function binaryFacet(view: DataView, at: number, points: Float32Array, start: number) {
  // Check the stored normal too, but use the winding of the vertices for drawing.
  for (let field = 0; field < 12; field++) {
    const value = view.getFloat32(at + field * 4, true);
    if (!(Math.abs(value) <= MAX_COORDINATE)) return false;
    if (field >= 3) points[start + field - 3] = value;
  }
  return hasArea(points, start);
}

function binary(view: DataView, count: number, limit: number): ReadStl {
  if (!count) return { status: "damaged" };
  if (count > limit) return { status: "too-large" };
  const points = new Float32Array(count * 9);
  let hasAttributes = false;
  for (let i = 0; i < count; i++) {
    const at = HEADER + i * RECORD;
    if (!binaryFacet(view, at, points, i * 9)) return { status: "damaged" };
    // Several writers use this word for incompatible color encodings.
    if (view.getUint16(at + 48, true)) hasAttributes = true;
  }
  return { status: "ready", points, hasAttributes };
}

function triple(fields: string[], at: number) {
  if (fields.length !== at + 3) return null;
  const numbers = fields
    .slice(at)
    .map((word) => (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(word) ? Number(word) : Number.NaN));
  return numbers.every((value) => Math.abs(value) <= MAX_COORDINATE) ? numbers : null;
}

function vertices(next: () => string[], points: Float32Array, at: number) {
  if (at + 9 > points.length) return false;
  for (let i = 0; i < 3; i++) {
    const vertex = next();
    const xyz = triple(vertex, 1);
    if (vertex[0] !== "vertex" || !xyz) return false;
    points.set(xyz, at + i * 3);
  }
  return hasArea(points, at);
}

function asciiFacet(line: string[], next: () => string[], points: Float32Array, at: number) {
  if (line[0] !== "facet" || line[1] !== "normal" || !triple(line, 2)) return false;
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
  if (next()[0] !== "solid") return failure();
  // Even a minimal facet takes more than 64 bytes. Bound the allocation by both inputs.
  const points = new Float32Array(Math.min(limit, Math.floor(text.length / 64)) * 9);
  let used = 0;
  for (let line = next(); line[0] !== "endsolid"; line = next()) {
    if (line[0] === "facet" && used === limit * 9) return { status: "too-large" };
    if (!asciiFacet(line, next, points, used)) return failure();
    used += 9;
  }
  if (!used || next().length) return failure();
  return { status: "ready", points: points.subarray(0, used), hasAttributes: false };
}

/** Callers bound the input bytes before reading them. A binary header can also start with "solid". */
export function readStl(bytes: Uint8Array, maxTriangles: number): ReadStl {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= HEADER) {
    const count = view.getUint32(80, true);
    if (count * RECORD + HEADER === bytes.length) return binary(view, count, maxTriangles);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { status: "damaged" };
  }
  if (/(?![\r\n\t])\p{Cc}/u.test(text)) return { status: "damaged" };
  return ascii(text, maxTriangles);
}
