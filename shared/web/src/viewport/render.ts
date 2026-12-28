import { type Camera, projection } from "./camera";
import type { Geometry, Marks, Tint, Vector } from "./geometry";
import { pipeline } from "./gpu";
import type { DrawBody, Scene } from "./scene";
import { type Strokes, startStrokes } from "./strokes";

const VERTEX = `#version 300 es
layout(location = 0) in vec3 point;
uniform mat4 clip;
uniform mat3 model;
uniform vec3 origin;
out vec3 position;
void main() {
  position = model * point + origin;
  gl_Position = clip * vec4(position, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
uniform vec3 color;
uniform bool unlit;
uniform float opacity;
in vec3 position;
out vec4 pixel;
void main() {
  // The supplied draw data needs no normals or app-specific tessellation metadata.
  float light = 1.0;
  if (!unlit) {
    vec3 normal = normalize(cross(dFdx(position), dFdy(position)));
    light = 0.64 + 0.36 * max(0.0, dot(normal, normalize(vec3(0.3, -0.6, 1.0))));
  }
  pixel = vec4(color * light, opacity);
}`;

const BODY: Vector = [1, 0.58, 0.26];
const HIGHLIGHT: Vector = [0.37, 0.83, 1];
const PLAIN = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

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

export function startRenderer(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext("webgl2", { antialias: true, alpha: true });
  if (!gl) return null;
  const program = pipeline(gl, VERTEX, FRAGMENT);
  const strokes = program && startStrokes(gl);
  if (program && !strokes) gl.deleteProgram(program);
  return strokes && new Renderer(gl, program, strokes);
}

export class Renderer {
  readonly #buffers = new Map<Geometry, DrawBuffer>();
  readonly #clip;
  readonly #model;
  readonly #origin;
  readonly #color;
  readonly #unlit;
  readonly #opacity;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly program: WebGLProgram,
    private readonly strokes: Strokes,
  ) {
    gl.enable(gl.DEPTH_TEST);
    // A tint lies exactly where the triangles it covers are.
    gl.depthFunc(gl.LEQUAL);
    // The canvas stays as solid as the body under the tint.
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
    this.#clip = gl.getUniformLocation(program, "clip");
    this.#model = gl.getUniformLocation(program, "model");
    this.#origin = gl.getUniformLocation(program, "origin");
    this.#color = gl.getUniformLocation(program, "color");
    this.#unlit = gl.getUniformLocation(program, "unlit");
    this.#opacity = gl.getUniformLocation(program, "opacity");
  }

  #release({ array, points, indices }: DrawBuffer) {
    this.gl.deleteVertexArray(array);
    this.gl.deleteBuffer(points);
    this.gl.deleteBuffer(indices);
  }

  #draw(body: DrawBody, target: Vector) {
    const { gl } = this;
    const buffer = this.#buffers.get(body.geometry);
    if (!buffer) return;
    const origin = body.transform?.[3] ?? [0, 0, 0];
    const [r, g, b] = body.highlighted ? HIGHLIGHT : (body.color ?? BODY);
    gl.uniformMatrix3fv(this.#model, false, body.matrix);
    gl.uniform3f(this.#origin, origin[0] - target[0], origin[1] - target[1], origin[2] - target[2]);
    gl.uniform3f(this.#color, r, g, b);
    gl.uniform1i(this.#unlit, body.geometry.lines ? 1 : 0);
    gl.bindVertexArray(buffer.array);
    if (buffer.indices) gl.drawElements(gl.TRIANGLES, buffer.count, gl.UNSIGNED_INT, 0);
    else
      gl.drawArrays(
        body.geometry.lines ? gl.LINES : gl.TRIANGLES,
        0,
        body.linePrefix === undefined ? buffer.count : body.linePrefix * 2,
      );
  }

  #tint({ geometry, first, count, color: [r, g, b], opacity }: Tint, [x, y, z]: Vector) {
    const { gl } = this;
    const buffer = this.#buffers.get(geometry);
    if (!buffer?.indices) return;
    gl.uniformMatrix3fv(this.#model, false, PLAIN);
    gl.uniform3f(this.#origin, -x, -y, -z);
    gl.uniform3f(this.#color, r, g, b);
    gl.uniform1i(this.#unlit, 1);
    gl.uniform1f(this.#opacity, opacity);
    gl.bindVertexArray(buffer.array);
    gl.drawElements(gl.TRIANGLES, count * 3, gl.UNSIGNED_INT, first * 3 * Uint32Array.BYTES_PER_ELEMENT);
  }

  #tints(tints: readonly Tint[], target: Vector) {
    if (!tints.length) return;
    this.gl.enable(this.gl.BLEND);
    for (const tint of tints) this.#tint(tint, target);
    this.gl.disable(this.gl.BLEND);
  }

  update(scene: Scene, marks: Marks) {
    for (const [geometry, buffer] of this.#buffers) {
      if (scene.retained.has(geometry)) continue;
      this.#release(buffer);
      this.#buffers.delete(geometry);
    }
    let uploaded = this.strokes.update(marks.strokes);
    if (uploaded === null) return false;
    for (const { geometry } of scene.visible) {
      if (this.#buffers.has(geometry)) continue;
      const buffer = upload(this.gl, geometry);
      if (!buffer) return false;
      this.#buffers.set(geometry, buffer);
      uploaded = true;
    }
    // Check allocation errors only on upload; getError can synchronize with the GPU.
    return !uploaded || this.gl.getError() === this.gl.NO_ERROR;
  }

  draw(scene: Scene, marks: Marks, camera: Camera, width: number, height: number) {
    const { gl } = this;
    const { canvas } = gl;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const { target, scale } = camera;
    const clip = projection(camera, [width, height], scene.bounds);
    gl.useProgram(this.program);
    gl.uniformMatrix4fv(this.#clip, false, clip);
    gl.uniform1f(this.#opacity, 1);
    for (const body of scene.visible) this.#draw(body, target);
    this.#tints(marks.tints, target);
    this.strokes.draw(marks.strokes, { clip, target, width, height, scale });
    gl.bindVertexArray(null);
  }

  dispose() {
    for (const buffer of this.#buffers.values()) this.#release(buffer);
    this.#buffers.clear();
    this.strokes.dispose();
    this.gl.deleteProgram(this.program);
  }

  /** The discarded canvas must not consume a browser context until garbage collection. */
  releaseCanvas() {
    this.dispose();
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
