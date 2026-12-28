import type { QualifiedTag } from "sax";
import { ArchiveError } from "../archive";
import { bounded, decimal, integer, type Mesh } from "./geometry";
import { target } from "./package";

export const PRODUCTION = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06";
const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

/** 3MF multiplies a row vector [x y z 1] by a 4 x 3 matrix. Its last row is translation, in mm here. */
export interface Placement {
  readonly matrix: readonly number[];
  readonly mirrored: boolean;
}

export interface Instance extends Placement {
  readonly document: string;
  readonly id: number;
  readonly printable: boolean;
}

function determinant(matrix: readonly number[]) {
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, h = 0, i = 0] = matrix;
  return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
}

function transform(tag: QualifiedTag, path: string, scale: number): Placement {
  const word = tag.attributes["transform"]?.value;
  if (word === undefined) return { matrix: IDENTITY, mirrored: false };
  const values = word.trim().split(/\s+/);
  if (values.length !== 12) throw new ArchiveError("damaged", path);
  const matrix = values.map((value, i) => bounded(decimal(value, path) * (i < 9 ? 1 : scale), path));
  const det = determinant(matrix);
  if (det === 0) throw new ArchiveError("damaged", path);
  return { matrix, mirrored: det < 0 };
}

function referencedDocument(tag: QualifiedTag, name: string, path: string) {
  const source = Object.values(tag.attributes).find((field) => field.local === "path");
  if (!source) return name;
  if (source.uri !== PRODUCTION) throw new ArchiveError("unsafe", path);
  return target(source.value, name.slice(0, name.lastIndexOf("/") + 1), path);
}

export function instance(tag: QualifiedTag, name: string, path: string, scale: number): Instance {
  const flag = tag.attributes["printable"]?.value ?? "1";
  if (!["0", "1", "true", "false"].includes(flag)) throw new ArchiveError("damaged", path);
  return {
    document: referencedDocument(tag, name, path),
    id: integer(tag, "objectid", path, 1),
    ...transform(tag, path, scale),
    printable: flag === "1" || flag === "true",
  };
}

function coordinate(m: readonly number[], row: readonly number[], index: number) {
  const axis = index % 3;
  const at = index - axis;
  let value = index >= 9 ? (m[9 + axis] ?? 0) : 0;
  for (let j = 0; j < 3; j++) value += (row[at + j] ?? 0) * (m[j * 3 + axis] ?? 0);
  return value;
}

export function compose(outer: Placement, inner: Placement, path: string): Placement {
  const matrix = inner.matrix.map((_, i, row) => bounded(coordinate(outer.matrix, row, i), path));
  if (!determinant(matrix)) throw new ArchiveError("damaged", path);
  return { matrix, mirrored: outer.mirrored !== inner.mirrored };
}

/** The extrema of an affine transform lie at corners of the box. Never rescan every vertex per copy. */
export function placedBounds(mesh: Mesh, placement: Placement, path: string) {
  const { matrix } = placement;
  const [low, high] = mesh.bounds;
  const lower = [];
  const upper = [];
  for (let axis = 0; axis < 3; axis++) {
    let min = matrix[9 + axis] ?? 0;
    let max = min;
    for (let j = 0; j < 3; j++) {
      const coefficient = matrix[j * 3 + axis] ?? 0;
      const a = coefficient * (low[j] ?? 0);
      const b = coefficient * (high[j] ?? 0);
      min += Math.min(a, b);
      max += Math.max(a, b);
    }
    lower.push(bounded(min, path));
    upper.push(bounded(max, path));
  }
  return { lower, upper };
}
