import type { QualifiedTag } from "sax";
import { ArchiveError } from "../archive";
import { type FaceBudget, type FaceValues, faceAttributes } from "./attributes";
import { LimitError } from "./limit";
import { required } from "./package";
import { hasArea } from "./stl";

// Storage applies once per mesh. The second budget counts the triangles the renderer could be asked to draw.
export const GEOMETRY_LIMITS = {
  points: 3_000_000,
  triangles: 2_000_000,
  instances: 20_000,
  objects: 10_000,
  annotations: 250_000,
  metadata: 4 * 1024 * 1024,
};
export const BUILD_LIMITS = { instances: 20_000, triangles: 40_000_000 };
export type Budget = typeof GEOMETRY_LIMITS;

export function spend(budget: Budget, field: keyof Budget, path: string, count = 1) {
  budget[field] -= count;
  if (budget[field] < 0) throw new LimitError(path, field);
}

export function integer(tag: QualifiedTag, name: string, path: string, min = 0) {
  const word = required(tag, name, path);
  const value = Number(word);
  if (!/^\d+$/.test(word) || value < min || value > 0xffff_ffff) throw new ArchiveError("damaged", path);
  return value;
}

export function bounded(value: number, path: string) {
  if (!(Math.abs(value) <= 10_000_000)) throw new ArchiveError("damaged", path);
  return value;
}

export function decimal(word: string, path: string) {
  if (word.length > 64 || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(word)) {
    throw new ArchiveError("damaged", path);
  }
  return bounded(Number(word), path);
}

export interface Mesh {
  readonly points: Float32Array;
  readonly triangles: Uint32Array;
  /** Sparse source data such as per-triangle paint or color, keyed by the retained triangle number. */
  readonly attributes: ReadonlyMap<string, FaceValues>;
  readonly bounds: readonly [Float32Array, Float32Array];
  /** Zero-based source face indices in ascending order. Volume ranges count even the collapsed faces. */
  readonly skippedFaces: Uint32Array;
}

// An XML mesh declares no vertex or triangle count. Grow typed buffers rather than retaining a JS object per point.
function triples<T extends Float32Array | Uint32Array>(make: new (size: number) => T) {
  let data = new make(96);
  let used = 0;
  return {
    append(a: number, b: number, c: number) {
      if (used === data.length) {
        const next = new make(data.length * 2);
        next.set(data);
        data = next;
      }
      data[used++] = a;
      data[used++] = b;
      data[used++] = c;
    },
    get count() {
      return used / 3;
    },
    copy(index: number, target: Float32Array, offset: number) {
      target.set(data.subarray(index * 3, index * 3 + 3), offset);
    },
    values: () => data.subarray(0, used) as T, // subarray preserves the concrete typed array constructor.
  };
}

export function meshReader(path: string, budget: Budget, scale: number, paint: FaceBudget) {
  const points = triples(Float32Array);
  const triangles = triples(Uint32Array);
  const corners = new Float32Array(9);
  const attributes = faceAttributes(path, paint);
  const min = new Float32Array(3).fill(Infinity);
  const max = new Float32Array(3).fill(-Infinity);
  const skipped: number[] = [];

  function point(tag: QualifiedTag, name: string, offset: number) {
    const index = integer(tag, name, path);
    if (index >= points.count) throw new ArchiveError("damaged", path);
    points.copy(index, corners, offset);
    return index;
  }

  function includeCorners() {
    for (let i = 0; i < corners.length; i++) {
      const axis = i % 3;
      const value = corners[i] ?? 0;
      min[axis] = Math.min(min[axis] ?? Infinity, value);
      max[axis] = Math.max(max[axis] ?? -Infinity, value);
    }
  }

  return {
    vertex(tag: QualifiedTag) {
      spend(budget, "points", path);
      const field = (name: string) => bounded(decimal(required(tag, name, path), path) * scale, path);
      points.append(field("x"), field("y"), field("z"));
    },
    triangle(tag: QualifiedTag) {
      spend(budget, "triangles", path);
      const a = point(tag, "v1", 0);
      const b = point(tag, "v2", 3);
      const c = point(tag, "v3", 6);
      if (!hasArea(corners, 0)) {
        skipped.push(triangles.count + skipped.length);
        return;
      }
      includeCorners();
      if (Object.keys(tag.attributes).length > 3) attributes.append(tag, triangles.count);
      triangles.append(a, b, c);
    },
    finish(): Mesh {
      if (!triangles.count) throw new ArchiveError("damaged", path);
      return {
        points: points.values(),
        triangles: triangles.values(),
        skippedFaces: Uint32Array.from(skipped),
        attributes: attributes.columns,
        bounds: [min, max],
      };
    },
  };
}
