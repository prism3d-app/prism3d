import type { Stroke } from "./geometry";
import { type Attribute, pipeline } from "./gpu";

/** Each line is a flat strip that always faces the viewer, so it can be thicker than one pixel in every browser. */
const VERTEX = `#version 300 es
layout(location = 0) in vec3 from;
layout(location = 1) in vec3 to;
layout(location = 2) in float along;
uniform mat4 clip;
uniform vec3 origin;
uniform vec2 size;
uniform float width;
uniform float scale;
uniform float dash;
out float at;
void main() {
  vec4 a = clip * vec4(from + origin, 1.0);
  vec4 b = clip * vec4(to + origin, 1.0);
  vec2 way = (b.xy - a.xy) * size;
  way = dot(way, way) > 1e-6 ? normalize(way) : vec2(1.0, 0.0);
  float end = gl_VertexID > 1 ? 1.0 : -1.0;
  float side = (gl_VertexID & 1) == 0 ? -1.0 : 1.0;
  // The square ends fill the gap where two lines meet, and make a dot of a line without a length.
  float past = dash > 0.0 ? 0.0 : end;
  vec4 place = end > 0.0 ? b : a;
  vec2 edge = (way * past + vec2(-way.y, way.x) * side) * width;
  at = (along + (end > 0.0 ? distance(from, to) : 0.0)) * scale;
  // Nearer to the viewer by as much as the strip covers, or the faces it runs along would hide half of it.
  float lift = (width + 1.0) / scale * length(vec3(clip[0].z, clip[1].z, clip[2].z));
  gl_Position = vec4(place.xy + edge / size, max(place.z - lift, -0.999), 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
uniform vec3 color;
uniform float dash;
in float at;
out vec4 pixel;
void main() {
  if (dash > 0.0 && mod(at, dash * 2.0) > dash) discard;
  pixel = vec4(color, 1.0);
}`;

/** Two points and a length. */
const LINE = 7;
const attributes: readonly Attribute[] = [
  [0, 3, 0],
  [1, 3, 3],
  [2, 1, 6],
];

/** The lines with how far each starts from where its run began, so that dashes carry on around a curve. */
function withLengths(points: Float32Array) {
  const count = Math.floor(points.length / 6);
  const lines = new Float32Array(count * LINE);
  let along = 0;
  for (let line = 0; line < count; line += 1) {
    const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = points.subarray(line * 6);
    lines.set([a, b, c, d, e, f, along], line * LINE);
    along += Math.hypot(d - a, e - b, f - c);
  }
  return lines;
}

interface Buffer {
  readonly array: WebGLVertexArrayObject;
  readonly lines: WebGLBuffer;
  readonly count: number;
}

function upload(gl: WebGL2RenderingContext, points: Float32Array): Buffer | null {
  const array = gl.createVertexArray();
  const lines = gl.createBuffer();
  if (!array || !lines) {
    gl.deleteVertexArray(array);
    gl.deleteBuffer(lines);
    return null;
  }
  gl.bindVertexArray(array);
  gl.bindBuffer(gl.ARRAY_BUFFER, lines);
  gl.bufferData(gl.ARRAY_BUFFER, withLengths(points), gl.STATIC_DRAW);
  for (const [place, size, start] of attributes) {
    gl.enableVertexAttribArray(place);
    gl.vertexAttribPointer(place, size, gl.FLOAT, false, LINE * 4, start * 4);
    gl.vertexAttribDivisor(place, 1);
  }
  return { array, lines, count: Math.floor(points.length / 6) };
}

export interface Frame {
  readonly clip: Float32Array;
  readonly target: readonly [number, number, number];
  /** CSS pixels. */
  readonly width: number;
  readonly height: number;
  /** CSS pixels per millimetre. */
  readonly scale: number;
}

export function startStrokes(gl: WebGL2RenderingContext) {
  const program = pipeline(gl, VERTEX, FRAGMENT);
  return program && new Strokes(gl, program);
}

export class Strokes {
  readonly #buffers = new Map<Float32Array, Buffer>();
  readonly #at;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly program: WebGLProgram,
  ) {
    const at = (name: string) => gl.getUniformLocation(program, name);
    this.#at = {
      clip: at("clip"),
      origin: at("origin"),
      size: at("size"),
      scale: at("scale"),
      width: at("width"),
      dash: at("dash"),
      color: at("color"),
    };
  }

  /** Whether any were new, or null when the graphics card has no room for them. */
  update(strokes: readonly Stroke[]) {
    let isNew = false;
    const wanted = new Set(strokes.map(({ points }) => points));
    for (const [points, buffer] of this.#buffers) if (!wanted.has(points)) this.#release(points, buffer);
    for (const points of wanted) {
      if (this.#buffers.has(points)) continue;
      const buffer = upload(this.gl, points);
      if (!buffer) return null;
      this.#buffers.set(points, buffer);
      isNew = true;
    }
    return isNew;
  }

  draw(strokes: readonly Stroke[], { clip, target: [x, y, z], width, height, scale }: Frame) {
    if (!strokes.length) return;
    const { gl } = this;
    const at = this.#at;
    gl.useProgram(this.program);
    gl.uniformMatrix4fv(at.clip, false, clip);
    gl.uniform3f(at.origin, -x, -y, -z);
    gl.uniform2f(at.size, width, height);
    gl.uniform1f(at.scale, scale);
    for (const { points, color, width: thick, dash = 0 } of strokes) {
      const buffer = this.#buffers.get(points);
      if (!buffer) continue;
      gl.uniform3f(at.color, ...color);
      gl.uniform1f(at.width, thick);
      gl.uniform1f(at.dash, dash);
      gl.bindVertexArray(buffer.array);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, buffer.count);
    }
  }

  #release(points: Float32Array, { array, lines }: Buffer) {
    this.gl.deleteVertexArray(array);
    this.gl.deleteBuffer(lines);
    this.#buffers.delete(points);
  }

  dispose() {
    for (const [points, buffer] of this.#buffers) this.#release(points, buffer);
    this.gl.deleteProgram(this.program);
  }
}
