import { hasArea, readStl } from "@prism3d/shared/stl";
import { checkSize, PreviewProblem, plainText } from "./limits";

export const maxTriangles = 50_000;
export const packedBytes = maxTriangles * 36;

function valid(condition: boolean): asserts condition {
  if (!condition) throw new PreviewProblem("This model is invalid or uses unsupported geometry.");
}

function coordinate(value: number) {
  valid(Math.abs(value) <= 10_000_000);
  return value;
}

function decimal(word: string) {
  valid(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(word));
  return coordinate(Number(word));
}

// Bound each record before splitting it into fields; never materialize all lines at once.
function* records(bytes: Uint8Array) {
  let count = 0;
  for (const [line] of plainText(bytes).matchAll(/[^\r\n]+/g)) {
    checkSize(++count, 400_000);
    checkSize(line.length, 4096);
    const text = (line.split("#", 1)[0] ?? "").trim();
    if (text) yield text.split(/\s+/);
  }
}

function index(word: string | undefined, count: number) {
  valid(word !== undefined && /^-?\d+$/.test(word));
  const n = Number(word);
  const position = n < 0 ? count + n : n - 1;
  valid(position >= 0 && position < count);
  return position;
}

type Point = [number, number, number];
type Obj = { v: Point[]; vt: number; vn: number; data: number[] };

function faceVertex(word: string, obj: Obj) {
  const parts = word.split("/");
  valid(parts.length <= 3);
  if (parts.length === 2 || parts[1]) index(parts[1], obj.vt);
  if (parts.length === 3) index(parts[2], obj.vn);
  const point = obj.v[index(parts[0], obj.v.length)];
  valid(point !== undefined);
  return point;
}

function difference(a: Point, b: Point): Point {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function normal(a: Point, b: Point, c: Point): Point {
  const [x, y, z] = difference(b, a);
  const [u, v, w] = difference(c, a);
  return [y * w - z * v, z * u - x * w, x * v - y * u];
}

function dot(a: Point, b: Point) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function checkQuad(a: Point, b: Point, c: Point, d: Point) {
  // The fourth corner must be in the first triangle's plane (within float
  // precision), and every turn must have the same nonzero winding.
  const n = normal(a, b, c);
  const ad = difference(d, a);
  valid(Math.abs(dot(n, ad)) <= 1e-7 * Math.hypot(...n) * Math.hypot(...ad));
  valid(dot(n, normal(b, c, d)) > 0);
  valid(dot(n, normal(c, d, a)) > 0);
  valid(dot(n, normal(d, a, b)) > 0);
}

function face(words: string[], obj: Obj) {
  valid(words.length >= 3);
  if (words.length > 4) {
    throw new PreviewProblem("This face is too large. Only triangles and convex quads are supported.");
  }
  checkSize(obj.data.length / 9 + words.length - 2, maxTriangles);
  const [a, b, c, d] = words.map((word) => faceVertex(word, obj));
  valid(a !== undefined && b !== undefined && c !== undefined);
  obj.data.push(...a, ...b, ...c);
  if (d) {
    checkQuad(a, b, c, d);
    obj.data.push(...a, ...c, ...d);
  }
}

function objRecord(obj: Obj, tag: string, args: string[]) {
  if (tag === "v") {
    checkSize(obj.v.length + 1, maxTriangles * 3);
    valid([3, 4, 6, 7].includes(args.length));
    const [x = 0, y = 0, z = 0] = args.map(decimal).map(Math.fround);
    obj.v.push([x, y, z]);
  } else if (tag === "vt" || tag === "vn") {
    valid(args.length <= 3);
    valid(args.length >= { vn: 3, vt: 1 }[tag]);
    args.forEach(decimal);
    obj[tag]++;
  } else {
    // Names and material references are inert. Never resolve a path or a URL.
    valid(["o", "g", "s", "mtllib", "usemtl"].includes(tag));
  }
}

function wavefront(bytes: Uint8Array) {
  const obj: Obj = { v: [], vt: 0, vn: 0, data: [] };
  for (const [tag = "", ...args] of records(bytes)) {
    if (tag === "f") face(args, obj);
    else objRecord(obj, tag, args);
  }
  return new Float32Array(obj.data);
}

function packed(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  valid(bytes.length % 36 === 0);
  checkSize(bytes.length, packedBytes);
  const data = new Float32Array(bytes.length / 4);
  for (let i = 0; i < data.length; i++) data[i] = coordinate(view.getFloat32(i * 4, true));
  return data;
}

export function triangles(ext: string, bytes: Uint8Array) {
  if (ext === "stl") {
    const mesh = readStl(bytes, maxTriangles);
    if (mesh.status === "too-large") throw new PreviewProblem("This file is too large to preview.", "too_large");
    valid(mesh.status === "ready");
    return mesh.points;
  }
  const data = ext === "obj" ? wavefront(bytes) : packed(bytes);
  valid(data.length > 0);
  for (let i = 0; i < data.length; i += 9) {
    valid(hasArea(data, i));
  }
  return data;
}
