import type { PlacedPart } from "@prism3d/shared/three-mf";
import type { Painting } from "../import/paint";
import { CONTROL_BYTES, type Issue, MESH_BYTES } from "./plate-input";

type Mesh = PlacedPart["mesh"];
interface Geometry {
  readonly points: Float32Array;
  readonly triangles?: Uint32Array;
}

/** The protocol uses little-endian triangle soup. Leave placement (including reflection) in the transform. */
function triangles({ points, triangles }: Geometry, first: number, count: number) {
  const bytes = new Uint8Array(count * 36);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < count * 3; i++) {
    const corner = first * 3 + i;
    const vertex = (triangles?.[corner] ?? corner) * 3;
    for (let axis = 0; axis < 3; axis++) {
      view.setFloat32((i * 3 + axis) * 4, points[vertex + axis] ?? NaN, true);
    }
  }
  return bytes;
}

// Even the shortest JSON paint entry costs more than 20 bytes. Bound expansion before serializing repeated copies.
const MAX_MARKS = Math.floor(CONTROL_BYTES / 20);
type Marks = Map<number, number>;

function wholeFaces(mesh: Mesh, paint: Painting): Marks | Issue {
  const marks: Marks = new Map();
  const layers = paint.get(mesh) ?? [];
  const [layer] = layers;
  if (!layer) return marks;
  if (layers.length !== 1 || layer.kind !== "filament") return "face-attribute";
  if (layer.count > MAX_MARKS) return "too-large";
  let split = false;
  layer.visit({
    split() {
      split = true;
    },
    leaf(face, state) {
      if (!split && state) marks.set(face, state - 1);
    },
  });
  return split ? "face-attribute" : marks;
}

/** Per invocation. Reused mesh spans share a binary handle, never the editable mesh's buffer. */
export class PlateMeshes {
  readonly bytes = new Map<string, Uint8Array>();
  readonly #spans = new Map<Geometry, Map<string, string>>();
  readonly #colors = new Map<Mesh, Marks>();
  #remaining: number;
  #marks = MAX_MARKS;

  constructor(limit: number) {
    this.#remaining = Math.min(limit, MESH_BYTES);
  }

  capture(mesh: Geometry, first: number, count: number) {
    const spans = this.#spans.get(mesh) ?? new Map<string, string>();
    const span = `${first}.${count}`;
    const previous = spans.get(span);
    if (previous) return previous;
    this.#remaining -= count * 36;
    if (this.#remaining < 0) return null;
    const handle = `mesh${this.bytes.size}`;
    this.bytes.set(handle, triangles(mesh, first, count));
    spans.set(span, handle);
    this.#spans.set(mesh, spans);
    return handle;
  }

  paint(mesh: Mesh, paint: Painting, first: number, count: number) {
    const colors = this.#colors.get(mesh) ?? wholeFaces(mesh, paint);
    if (typeof colors === "string") return colors;
    this.#colors.set(mesh, colors);
    const rows: { face: number; material: number }[] = [];
    if (!colors.size) return rows;
    for (let face = 0; face < count; face++) {
      const material = colors.get(first + face);
      if (material === undefined) continue;
      if (--this.#marks < 0) return "too-large";
      rows.push({ face, material });
    }
    return rows;
  }
}
