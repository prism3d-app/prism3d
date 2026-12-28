import { type Bounds, boundsOf, type Geometry, unionBounds } from "./geometry";
import type { Scene } from "./scene";

interface DrawBuffer {
  readonly array: WebGLVertexArrayObject;
  readonly points: WebGLBuffer;
  readonly indices: WebGLBuffer | null;
  readonly count: number;
}

function upload(gl: WebGL2RenderingContext, { points, triangles }: Geometry): DrawBuffer | null {
  const array = gl.createVertexArray();
  const vertex = gl.createBuffer();
  const indices = triangles ? gl.createBuffer() : null;
  if (!array || !vertex || (triangles && !indices)) {
    gl.deleteVertexArray(array);
    gl.deleteBuffer(vertex);
    gl.deleteBuffer(indices);
    return null;
  }
  gl.bindVertexArray(array);
  gl.bindBuffer(gl.ARRAY_BUFFER, vertex);
  gl.bufferData(gl.ARRAY_BUFFER, points, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
  if (triangles) {
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, triangles, gl.STATIC_DRAW);
  }
  return { array, points: vertex, indices, count: triangles?.length ?? points.length / 3 };
}

/** Bodies and caps share buffers by immutable geometry identity, not by draw role. */
export class Meshes {
  readonly #buffers = new Map<Geometry, DrawBuffer>();
  readonly #capBoxes = new WeakMap<Geometry, Bounds | null>();
  #requestedCaps: readonly Geometry[] | undefined;
  #caps = new Set<Geometry>();
  #capBounds: Bounds | null = null;

  constructor(private readonly gl: WebGL2RenderingContext) {}

  get caps(): ReadonlySet<Geometry> {
    return this.#caps;
  }

  get capBounds() {
    return this.#capBounds;
  }

  get(geometry: Geometry) {
    return this.#buffers.get(geometry);
  }

  #capBox(geometry: Geometry) {
    if (!geometry.triangles || geometry.lines) return null;
    const prior = this.#capBoxes.get(geometry);
    if (prior !== undefined) return prior;
    const box = boundsOf(geometry);
    this.#capBoxes.set(geometry, box);
    return box;
  }

  #setCaps(caps: readonly Geometry[] | undefined) {
    if (caps === this.#requestedCaps) return;
    this.#requestedCaps = caps;
    this.#caps.clear();
    this.#capBounds = null;
    for (const geometry of caps ?? []) {
      const box = this.#capBox(geometry);
      if (!box) continue;
      this.#caps.add(geometry);
      this.#capBounds = this.#capBounds ? unionBounds(this.#capBounds, box) : box;
    }
  }

  /** Whether any were new, or null when a buffer could not be allocated. */
  update(scene: Scene, caps: readonly Geometry[] | undefined) {
    this.#setCaps(caps);
    for (const [geometry, buffer] of this.#buffers) {
      if (scene.retained.has(geometry) || this.#caps.has(geometry)) continue;
      this.#release(buffer);
      this.#buffers.delete(geometry);
    }
    const wanted = new Set(scene.visible.map(({ geometry }) => geometry));
    for (const geometry of this.#caps) wanted.add(geometry);
    let uploaded = false;
    for (const geometry of wanted) {
      if (this.#buffers.has(geometry)) continue;
      const buffer = upload(this.gl, geometry);
      if (!buffer) return null;
      this.#buffers.set(geometry, buffer);
      uploaded = true;
    }
    return uploaded;
  }

  #release({ array, points, indices }: DrawBuffer) {
    this.gl.deleteVertexArray(array);
    this.gl.deleteBuffer(points);
    this.gl.deleteBuffer(indices);
  }

  dispose() {
    for (const buffer of this.#buffers.values()) this.#release(buffer);
    this.#buffers.clear();
  }
}
