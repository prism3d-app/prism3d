import { mock, spyOn } from "bun:test";

/** Only the platform GL calls are replaced. Camera, scene, controller and render scheduling are real. */
export function graphics(canvas: HTMLCanvasElement) {
  let id = 0;
  const gl = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    LINK_STATUS: 3,
    DEPTH_TEST: 4,
    ARRAY_BUFFER: 5,
    ELEMENT_ARRAY_BUFFER: 6,
    STATIC_DRAW: 7,
    FLOAT: 8,
    TRIANGLES: 9,
    LINES: 11,
    UNSIGNED_INT: 10,
    COLOR_BUFFER_BIT: 16,
    DEPTH_BUFFER_BIT: 32,
    NO_ERROR: 0,
    createShader: mock((): object | null => ({ id: ++id })),
    createProgram: mock((): object | null => ({ id: ++id })),
    createVertexArray: mock((): object | null => ({ id: ++id })),
    createBuffer: mock((): object | null => ({ id: ++id })),
    getProgramParameter: mock(() => true),
    getExtension: mock((_name: string): Pick<WEBGL_lose_context, "loseContext"> | null => null),
    getError: mock(() => 0),
    getUniformLocation: mock(),
    useProgram: mock(),
    enable: mock(),
    shaderSource: mock(),
    compileShader: mock(),
    attachShader: mock(),
    linkProgram: mock(),
    deleteShader: mock(),
    deleteProgram: mock(),
    deleteVertexArray: mock(),
    deleteBuffer: mock(),
    bindVertexArray: mock(),
    bindBuffer: mock(),
    bufferData: mock(),
    enableVertexAttribArray: mock(),
    vertexAttribPointer: mock(),
    uniformMatrix3fv: mock(),
    uniformMatrix4fv: mock(),
    uniform3f: mock(),
    uniform1i: mock(),
    drawElements: mock(),
    drawArrays: mock(),
    viewport: mock(),
    clear: mock(),
  };
  // The test double implements just the WebGL methods the viewport uses.
  const context = spyOn(canvas, "getContext").mockReturnValue(gl as unknown as WebGL2RenderingContext);
  return { gl, context, webgl: context("webgl2") };
}
