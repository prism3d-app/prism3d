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

function coordinate(m: readonly number[], data: ArrayLike<number>, at: number, axis: number, translate: boolean) {
  let value = translate ? (m[9 + axis] ?? 0) : 0;
  for (let j = 0; j < 3; j++) value += (data[at + j] ?? 0) * (m[j * 3 + axis] ?? 0);
  return value;
}

export function compose(outer: Placement, inner: Placement, path: string): Placement {
  const matrix = inner.matrix.map((_, i, row) =>
    bounded(coordinate(outer.matrix, row, i - (i % 3), i % 3, i >= 9), path),
  );
  if (!determinant(matrix)) throw new ArchiveError("damaged", path);
  return { matrix, mirrored: outer.mirrored !== inner.mirrored };
}

/** Verify the combined transform, not just its individual factors. Instances still share the original vertex table. */
export function checkPlacement(mesh: Mesh, placement: Placement, path: string) {
  const { matrix } = placement;
  const { points } = mesh;
  for (let i = 0; i < points.length; i += 3) {
    for (let axis = 0; axis < 3; axis++) {
      bounded(coordinate(matrix, points, i, axis, true), path);
    }
  }
}
