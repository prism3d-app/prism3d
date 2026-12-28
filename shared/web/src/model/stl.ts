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

function binary(view: DataView, count: number, limit: number): ReadStl {
  if (!count) return { status: "damaged" };
  if (count > limit) return { status: "too-large" };
  const points = new Float32Array(count * 9);
  let hasAttributes = false;
  for (let i = 0; i < count; i++) {
    const at = HEADER + i * RECORD;
    // Check the stored normal too, but use the winding of the vertices for drawing.
    for (let field = 0; field < 12; field++) {
      const value = view.getFloat32(at + field * 4, true);
      if (!(Math.abs(value) <= MAX_COORDINATE)) return { status: "damaged" };
      if (field >= 3) points[i * 9 + field - 3] = value;
    }
    if (!hasArea(points, i * 9)) return { status: "damaged" };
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

function facet(next: () => string[], points: Float32Array, at: number) {
  if (next().join(" ") !== "outer loop" || at + 9 > points.length) return false;
  for (let i = 0; i < 3; i++) {
    const line = next();
    const xyz = triple(line, 1);
    if (line[0] !== "vertex" || !xyz) return false;
    points.set(xyz, at + i * 3);
  }
  return next().join(" ") === "endloop" && next().join(" ") === "endfacet" && hasArea(points, at);
}

function ascii(text: string, limit: number): ReadStl {
  if (/(?![\r\n\t])\p{Cc}/u.test(text)) return { status: "damaged" };
  const lines = text.matchAll(/[^\r\n]+/g);
  let failure: ReadStl = { status: "damaged" };
  function next(): string[] {
    for (const [line] of lines) {
      if (line.length > MAX_LINE) {
        failure = { status: "too-large" };
        return [""];
      }
      const record = line.trim();
      if (record) return record.split(/\s+/);
    }
    return [];
  }
  if (next()[0] !== "solid") return failure;
  // Even a minimal facet takes more than 64 bytes. Bound the allocation by both inputs.
  const points = new Float32Array(Math.min(limit, Math.floor(text.length / 64)) * 9);
  let used = 0;
  for (let line = next(); line[0] !== "endsolid"; line = next()) {
    if (line[0] !== "facet" || line[1] !== "normal" || !triple(line, 2)) return failure;
    if (used === limit * 9) return { status: "too-large" };
    if (!facet(next, points, used)) return failure;
    used += 9;
  }
  if (!used || next().length) return failure;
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
  return ascii(text, maxTriangles);
}
