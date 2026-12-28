import { type Camera, projection } from "./camera";
import type { Geometry, Vector } from "./geometry";
import type { DrawBody, Scene } from "./scene";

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
in vec3 position;
out vec4 pixel;
void main() {
  // The supplied draw data needs no normals or app-specific tessellation metadata.
  float light = 1.0;
  if (!unlit) {
    vec3 normal = normalize(cross(dFdx(position), dFdy(position)));
    light = 0.64 + 0.36 * max(0.0, dot(normal, normalize(vec3(0.3, -0.6, 1.0))));
  }
  pixel = vec4(color * light, 1.0);
}`;

const BODY: Vector = [1, 0.58, 0.26];
const HIGHLIGHT: Vector = [0.37, 0.83, 1];

function compile(gl: WebGL2RenderingContext, type: number, source: string) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  return shader;
}

function pipeline(gl: WebGL2RenderingContext) {
  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT);
  const program = vertex && fragment && gl.createProgram();
  if (program) {
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
  }
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!program || !gl.getProgramParameter(program, gl.LINK_STATUS)) {
    if (program) gl.deleteProgram(program);
    return null;
  }
  return program;
}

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
  const program = pipeline(gl);
  return program && new Renderer(gl, program);
}

export class Renderer {
  readonly #buffers = new Map<Geometry, DrawBuffer>();
  readonly #clip;
  readonly #model;
  readonly #origin;
  readonly #color;
  readonly #unlit;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly program: WebGLProgram,
  ) {
    gl.useProgram(program);
    gl.enable(gl.DEPTH_TEST);
    this.#clip = gl.getUniformLocation(program, "clip");
    this.#model = gl.getUniformLocation(program, "model");
    this.#origin = gl.getUniformLocation(program, "origin");
    this.#color = gl.getUniformLocation(program, "color");
    this.#unlit = gl.getUniformLocation(program, "unlit");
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
    else gl.drawArrays(body.geometry.lines ? gl.LINES : gl.TRIANGLES, 0, buffer.count);
  }

  update(scene: Scene) {
    for (const [geometry, buffer] of this.#buffers) {
      if (scene.retained.has(geometry)) continue;
      this.#release(buffer);
      this.#buffers.delete(geometry);
    }
    let uploaded = false;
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

  draw(scene: Scene, camera: Camera, width: number, height: number, canvas: HTMLCanvasElement) {
    const { gl } = this;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.uniformMatrix4fv(this.#clip, false, projection(camera, [width, height], scene.bounds));
    for (const body of scene.visible) this.#draw(body, camera.target);
    gl.bindVertexArray(null);
  }

  dispose() {
    for (const buffer of this.#buffers.values()) this.#release(buffer);
    this.#buffers.clear();
    this.gl.deleteProgram(this.program);
  }

  /** The discarded canvas must not consume a browser context until garbage collection. */
  releaseCanvas() {
    this.dispose();
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
