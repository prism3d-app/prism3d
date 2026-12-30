import { NO_SECTION, SECTION_GLSL, type Section, sectionAt, type ViewAppearance } from "./appearance";
import { type Camera, projection } from "./camera";
import { type Marks, subtract, type Tint, type Vector } from "./geometry";
import { pipeline } from "./gpu";
import { Meshes } from "./meshes";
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
${SECTION_GLSL}
void main() {
  // The supplied draw data needs no normals or app-specific tessellation metadata.
  float light = 1.0;
  if (!unlit) {
    vec3 normal = normalize(cross(dFdx(position), dFdy(position)));
    light = 0.64 + 0.36 * max(0.0, dot(normal, normalize(vec3(0.3, -0.6, 1.0))));
  }
  if (sectionDistance(position) > 0.0) discard;
  pixel = vec4(color * light * opacity, opacity);
}`;

const BODY: Vector = [1, 0.58, 0.26];
const HIGHLIGHT: Vector = [0.37, 0.83, 1];
const CUT: Vector = [0.14, 0.16, 0.18];
const SEE_THROUGH_OPACITY = 0.22;
const ZERO: Vector = [0, 0, 0];
const PLAIN = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

export function startRenderer(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext("webgl2", { antialias: true, alpha: true, premultipliedAlpha: true });
  if (!gl) return null;
  const program = pipeline(gl, VERTEX, FRAGMENT);
  const strokes = program && startStrokes(gl);
  if (program && !strokes) gl.deleteProgram(program);
  return strokes && new Renderer(gl, program, strokes);
}

export class Renderer {
  readonly #meshes;
  readonly #at;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly program: WebGLProgram,
    private readonly strokes: Strokes,
  ) {
    gl.enable(gl.DEPTH_TEST);
    // A tint lies exactly where the triangles it covers are.
    gl.depthFunc(gl.LEQUAL);
    this.#meshes = new Meshes(gl);
    const at = (name: string) => gl.getUniformLocation(program, name);
    this.#at = {
      clip: at("clip"),
      section: at("section"),
      model: at("model"),
      origin: at("origin"),
      color: at("color"),
      unlit: at("unlit"),
      opacity: at("opacity"),
    };
  }

  #material(matrix: Float32Array, origin: Vector, color: Vector, unlit: boolean) {
    const { gl } = this;
    const at = this.#at;
    gl.uniformMatrix3fv(at.model, false, matrix);
    gl.uniform3f(at.origin, ...origin);
    gl.uniform3f(at.color, ...color);
    gl.uniform1i(at.unlit, unlit ? 1 : 0);
  }

  #draw(body: DrawBody, target: Vector) {
    const { gl } = this;
    const buffer = this.#meshes.get(body.geometry);
    if (!buffer) return;
    const color = body.highlighted ? HIGHLIGHT : (body.color ?? BODY);
    this.#material(body.matrix, subtract(body.transform?.[3] ?? ZERO, target), color, !!body.geometry.lines);
    gl.bindVertexArray(buffer.array);
    if (buffer.indices) gl.drawElements(gl.TRIANGLES, buffer.count, gl.UNSIGNED_INT, 0);
    else if (body.lineRange) {
      const [start, end] = body.lineRange;
      gl.drawArrays(gl.LINES, start * 2, (end - start) * 2);
    } else gl.drawArrays(body.geometry.lines ? gl.LINES : gl.TRIANGLES, 0, buffer.count);
  }

  #tint({ geometry, first, count, color, opacity }: Tint, target: Vector) {
    const { gl } = this;
    const buffer = this.#meshes.get(geometry);
    if (!buffer?.indices) return;
    this.#material(PLAIN, subtract(ZERO, target), color, true);
    gl.uniform1f(this.#at.opacity, opacity);
    gl.bindVertexArray(buffer.array);
    gl.drawElements(gl.TRIANGLES, count * 3, gl.UNSIGNED_INT, first * 3 * Uint32Array.BYTES_PER_ELEMENT);
  }

  #tints(scene: Scene, tints: readonly Tint[], target: Vector) {
    for (const tint of tints) {
      if (scene.tintable.has(tint.geometry)) this.#tint(tint, target);
    }
  }

  #caps(target: Vector) {
    const { gl } = this;
    if (!this.#meshes.caps.size) return;
    gl.uniform4f(this.#at.section, ...NO_SECTION);
    gl.uniform1f(this.#at.opacity, 1);
    this.#material(PLAIN, subtract(ZERO, target), CUT, true);
    for (const geometry of this.#meshes.caps) {
      const buffer = this.#meshes.get(geometry);
      if (!buffer) continue;
      gl.bindVertexArray(buffer.array);
      gl.drawElements(gl.TRIANGLES, buffer.count, gl.UNSIGNED_INT, 0);
    }
  }

  #solid(scene: Scene, marks: Marks, target: Vector, section: Section) {
    const { gl } = this;
    gl.uniform4f(this.#at.section, ...section);
    gl.uniform1f(this.#at.opacity, 1);
    for (const body of scene.visible) if (!body.translucent) this.#draw(body, target);
    if (marks.tints.length) {
      // The canvas stays as solid as the body under the tint.
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
      gl.enable(gl.BLEND);
      this.#tints(scene, marks.tints, target);
      gl.disable(gl.BLEND);
    }
    this.#caps(target);
    const transparent = scene.visible.filter((body) => body.translucent);
    if (transparent.length) this.#translucent(transparent, scene, [], target, section);
  }

  #seeThrough(scene: Scene, marks: Marks, target: Vector, section: Section) {
    this.#caps(target);
    this.#translucent(scene.visible, scene, marks.tints, target, section);
  }

  #translucent(bodies: readonly DrawBody[], scene: Scene, tints: readonly Tint[], target: Vector, section: Section) {
    const { gl } = this;
    gl.uniform4f(this.#at.section, ...section);
    gl.uniform1f(this.#at.opacity, SEE_THROUGH_OPACITY);
    // Both sides are drawn. Test against opaque caps only (caps win ties), so near faces cannot hide far ones.
    gl.depthFunc(gl.LESS);
    gl.depthMask(false);
    // Screen the premultiplied RGB: 1 - (1 - drawn) * (1 - incoming).
    // Like accumulated opacity, it is order-independent, even for intersecting bodies.
    gl.blendFuncSeparate(gl.ONE_MINUS_DST_COLOR, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.enable(gl.BLEND);
    for (const body of bodies) if (!body.geometry.lines) this.#draw(body, target);
    this.#tints(scene, tints, target);
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.depthFunc(gl.LEQUAL);
    // With no depth writes from transparent faces, lines and mark strokes remain visible.
    gl.uniform1f(this.#at.opacity, 1);
    for (const body of bodies) if (body.geometry.lines) this.#draw(body, target);
  }

  update(scene: Scene, marks: Marks, caps: ViewAppearance["caps"]) {
    const strokes = this.strokes.update(marks.strokes);
    if (strokes === null) return false;
    const meshes = this.#meshes.update(scene, caps);
    if (meshes === null) return false;
    // Check allocation errors only on upload; getError can synchronize with the GPU.
    return (!strokes && !meshes) || this.gl.getError() === this.gl.NO_ERROR;
  }

  draw(scene: Scene, marks: Marks, appearance: ViewAppearance, camera: Camera, width: number, height: number) {
    const { gl } = this;
    const { canvas } = gl;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const { target, scale } = camera;
    const clip = projection(camera, [width, height], scene.bounds, this.#meshes.capBounds);
    const section = sectionAt(appearance.clip, target);
    gl.useProgram(this.program);
    gl.uniformMatrix4fv(this.#at.clip, false, clip);
    if (appearance.seeThrough) this.#seeThrough(scene, marks, target, section);
    else this.#solid(scene, marks, target, section);
    this.strokes.draw(marks.strokes, { clip, section, target, width, height, scale });
    gl.bindVertexArray(null);
  }

  dispose() {
    this.#meshes.dispose();
    this.strokes.dispose();
    this.gl.deleteProgram(this.program);
  }

  /** The discarded canvas must not consume a browser context until garbage collection. */
  releaseCanvas() {
    this.dispose();
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
