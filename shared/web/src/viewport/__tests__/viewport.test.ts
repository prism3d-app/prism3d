import { expect, mock, spyOn, test } from "bun:test";
import { axes } from "../camera";
import { bodyId, type ViewBody, Viewport } from "../index";
import { graphics } from "./gl";

const body = {
  id: bodyId("part"),
  geometry: { points: new Float32Array([0, 0, 0, 30, 0, 1, 0, 20, 0]), triangles: new Uint32Array([0, 1, 2]) },
} satisfies ViewBody;

function display() {
  const canvas = document.createElement("canvas");
  Object.defineProperties(canvas, { clientWidth: { value: 900, configurable: true }, clientHeight: { value: 600 } });
  const frames: FrameRequestCallback[] = [];
  const request = spyOn(globalThis, "requestAnimationFrame").mockImplementation((done) => frames.push(done));
  const cancel = spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => undefined);
  const paint = () => {
    for (const done of frames.splice(0)) done(0);
  };
  const { gl, context } = graphics(canvas);
  const status = mock();
  const camera = mock();
  const dispose = () => {
    request.mockRestore();
    cancel.mockRestore();
    context.mockRestore();
  };
  return { canvas, paint, gl, status, camera, cancel, dispose };
}

test("camera changes and presentation reuse GPU geometry; replacing one body releases only its buffers", () => {
  const { canvas, gl, status, camera, paint, dispose } = display();
  const view = new Viewport(canvas, { status, camera });
  try {
    view.setInsets({ left: 200, bottom: 40 });
    const copy = { ...body, id: bodyId("copy") };
    expect(view.setBodies([body, copy])).toBe("ready");
    view.reset();
    paint();
    expect(status.mock.calls).toEqual([["ready"]]);
    expect(view.camera.offset).toEqual([100, 20]);
    expect(gl.bufferData).toHaveBeenCalledTimes(2);
    expect(gl.drawElements).toHaveBeenCalledTimes(2);

    view.setDragMode("pan");
    view.setView("left");
    view.zoom(2);
    view.zoom(-1);
    paint();
    const chosen = view.camera;
    expect(axes(chosen.angles)[2][0]).toBeCloseTo(-1);
    expect(camera).toHaveBeenLastCalledWith(chosen);
    expect(gl.bufferData).toHaveBeenCalledTimes(2);

    const unindexed = { ...copy, geometry: { points: body.geometry.points }, color: [1, 1, 1] as const };
    expect(view.setBodies([{ ...body, highlighted: true }, unindexed])).toBe("ready");
    paint();
    expect(view.camera).toBe(chosen);
    expect(gl.bufferData).toHaveBeenCalledTimes(3);
    expect(gl.drawArrays).toHaveBeenLastCalledWith(gl.TRIANGLES, 0, 3);
    expect(view.setBodies([{ ...unindexed, visible: false }])).toBe("ready");
    paint();
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(2);
    expect(view.setBodies([{ ...body, geometry: { points: new Float32Array() } }])).toBe("invalid");
    expect(view.camera).toBe(chosen);
  } finally {
    view.dispose();
    dispose();
  }
  expect(gl.deleteProgram).toHaveBeenCalledTimes(2);
});

test("context loss leaves the camera and model alone, and restoration uploads exactly once", () => {
  const { canvas, gl, status, paint, dispose } = display();
  const view = new Viewport(canvas, { status });
  try {
    view.setBodies([body]);
    view.reset();
    paint();
    const last = view.camera;
    const loss = new Event("webglcontextlost", { cancelable: true });
    canvas.dispatchEvent(loss);
    expect(loss.defaultPrevented).toBe(true);
    paint();
    expect(gl.bufferData).toHaveBeenCalledTimes(2);
    canvas.dispatchEvent(new Event("webglcontextrestored"));
    paint();
    expect(gl.bufferData).toHaveBeenCalledTimes(4);
    expect(view.camera).toBe(last);
    expect(status.mock.calls).toEqual([["ready"], ["unavailable"], ["ready"]]);
  } finally {
    view.dispose();
    dispose();
  }
});

test("a segment interval changes draw offset and count without moving the camera or reuploading", () => {
  const { canvas, paint, gl, dispose } = display();
  const view = new Viewport(canvas);
  const line: ViewBody = {
    id: bodyId("two segments"),
    geometry: { points: new Float32Array([0, 0, 0, 5, 0, 0, 0, 1, 1, 5, 1, 1]), lines: true },
  };
  try {
    expect(view.setBodies([line])).toBe("ready");
    view.fit();
    paint();
    const camera = view.camera;
    expect(gl.drawArrays).toHaveBeenLastCalledWith(gl.LINES, 0, 4);
    for (const lineRange of [
      [0, 1],
      [1, 2],
      [2, 2],
      [0, 2],
    ] as const) {
      expect(view.setBodies([{ ...line, lineRange }])).toBe("ready");
      paint();
      expect(gl.drawArrays).toHaveBeenLastCalledWith(gl.LINES, lineRange[0] * 2, (lineRange[1] - lineRange[0]) * 2);
    }
    for (const lineRange of [
      [0, 3],
      [-1, 2],
      [0.5, 1],
      [0, NaN],
      [2, 1],
    ] as const) {
      expect(view.setBodies([{ ...line, lineRange }])).toBe("invalid");
    }
    for (const lineRange of [null, [1], [0, 1, 2]] as unknown as NonNullable<ViewBody["lineRange"]>[]) {
      expect(view.setBodies([{ ...line, lineRange }])).toBe("invalid");
    }
    expect(view.setBodies([{ ...body, lineRange: [0, 1] }])).toBe("invalid");
    paint();
    expect(gl.drawArrays).toHaveBeenLastCalledWith(gl.LINES, 0, 4);
    expect(view.camera).toBe(camera);
    view.fit();
    expect(view.camera).toEqual(camera);
    expect(gl.bufferData).toHaveBeenCalledTimes(1);
  } finally {
    view.dispose();
    dispose();
  }
});

test("unavailable GL and GPU allocation failures are reported without retrying every frame", () => {
  const { canvas, gl, status, paint, cancel, dispose } = display();
  gl.getProgramParameter.mockReturnValueOnce(false);
  const view = new Viewport(canvas, { status });
  try {
    paint();
    expect(status.mock.calls).toEqual([["unavailable"]]);
    canvas.dispatchEvent(new Event("webglcontextrestored"));
    view.setBodies([body]);
    gl.getError.mockReturnValueOnce(1);
    paint();
    expect(status.mock.calls).toEqual([["unavailable"], ["ready"], ["unavailable"]]);
    view.setView("bottom");
    paint();
    expect(gl.bufferData).toHaveBeenCalledTimes(2);
    canvas.dispatchEvent(new Event("webglcontextrestored"));
    gl.createBuffer.mockReturnValueOnce(null);
    paint();
    expect(status).toHaveBeenLastCalledWith("unavailable");
    canvas.dispatchEvent(new Event("webglcontextrestored"));
  } finally {
    view.dispose();
    expect(cancel).toHaveBeenCalledTimes(1);
    dispose();
  }
});

test("an initial Fit can wait for a nonzero layout and honor explicit area bounds", () => {
  const { canvas, paint, dispose } = display();
  const view = new Viewport(canvas, {
    fitBounds: () => [
      [10, 0, 0],
      [30, 20, 0],
    ],
  });
  try {
    Object.defineProperty(canvas, "clientWidth", { value: 0 });
    view.fit();
    paint();
    expect(view.camera.target).toEqual([0, 0, 0]);
    Object.defineProperty(canvas, "clientWidth", { value: 640 });
    view.setView("top");
    paint();
    expect(view.camera.target).toEqual([20, 10, 0]);
  } finally {
    view.dispose();
    dispose();
  }
});

test("tearing down the canvas frees its browser context promptly", () => {
  const { canvas, gl, status, dispose } = display();
  const loseContext = mock();
  gl.getExtension.mockReturnValue({ loseContext });
  const view = new Viewport(canvas, { status });
  try {
    view.dispose();
    expect(loseContext).toHaveBeenCalledTimes(1);
    expect(status.mock.calls).toEqual([["ready"]]);
  } finally {
    dispose();
  }
});

test("line geometry renders unlit in the same scene, and odd point counts are refused", () => {
  const { canvas, gl, paint, dispose } = display();
  const view = new Viewport(canvas);
  try {
    const line: ViewBody = {
      id: bodyId("axis"),
      geometry: { points: new Float32Array([0, 0, 0, 1, 0, 0]), lines: true },
    };
    expect(view.setBodies([body, line])).toBe("ready");
    paint();
    expect(gl.drawArrays).toHaveBeenLastCalledWith(gl.LINES, 0, 2);
    expect(gl.uniform1i.mock.calls.map(([, unlit]) => unlit)).toEqual([0, 1]);
    expect(view.setBodies([{ ...line, geometry: { ...line.geometry, points: body.geometry.points } }])).toBe("invalid");
  } finally {
    view.dispose();
    dispose();
  }
});

const red = [1, 0, 0] as const;

test("the section stays in world space as the camera moves and clips both kinds of marks without reuploading", () => {
  const { canvas, gl, paint, dispose } = display();
  const view = new Viewport(canvas);
  const tint = { geometry: body.geometry, first: 0, count: 1, color: red, opacity: 0.25 };
  const stroke = { points: new Float32Array([0, 0, 0, 30, 0, 1]), color: red, width: 2 };
  const sections: unknown[] = [];
  const sectionAtDraw = () => sections.push(gl.uniform4f.mock.calls.at(-1));
  gl.drawElements.mockImplementation(sectionAtDraw);
  gl.drawArraysInstanced.mockImplementation(sectionAtDraw);
  try {
    view.setBodies([body]);
    view.setMarks({ tints: [tint], strokes: [stroke] });
    paint();
    expect(sections.splice(0)).toEqual(Array(3).fill(["section", 0, 0, 0, 0]));
    gl.uniform4f.mockClear();
    view.setAppearance({ clip: { normal: [2, 1, 0], offset: 50 } });
    paint();
    expect(sections.splice(0)).toEqual(Array(3).fill(["section", 2, 1, 0, 50]));
    // Both the surface shader and the stroke shader receive the plane.
    expect(gl.uniform4f.mock.calls).toEqual(Array(2).fill(["section", 2, 1, 0, 50]));
    view.fit(); // The target becomes [15, 10, 0.5], not the world origin.
    paint();
    expect(sections.splice(0)).toEqual(Array(3).fill(["section", 2, 1, 0, 10]));
    view.setAppearance({});
    paint();
    expect(sections).toEqual(Array(3).fill(["section", 0, 0, 0, 0]));
    expect(gl.bufferData).toHaveBeenCalledTimes(3);
  } finally {
    view.dispose();
    dispose();
  }
});

test("indexed section caps render solid on their plane without affecting fit or replacing body buffers", () => {
  const { canvas, gl, paint, dispose } = display();
  const view = new Viewport(canvas);
  const cap = {
    points: new Float32Array([12, 0, 100, 12, 20, 100, 12, 0, 200, 12, 20, 200]),
    triangles: new Uint32Array([0, 1, 2, 1, 3, 2]),
  };
  const rearCap = {
    points: new Float32Array([12, 0, -250, 12, 20, -250, 12, 0, -200]),
    triangles: new Uint32Array([0, 1, 2]),
  };
  const passes: unknown[] = [];
  gl.drawElements.mockImplementation((_mode, count) =>
    passes.push([count, gl.uniform4f.mock.calls.at(-1), gl.uniform1f.mock.calls.at(-1)]),
  );
  try {
    view.setBodies([body]);
    view.setView("top");
    view.fit();
    const fitted = view.camera;
    const clip = { normal: [1, 0, 0] as const, offset: 12 };
    view.setAppearance({ clip, caps: [cap, rearCap] });
    view.fit();
    paint();
    expect(view.camera).toEqual(fitted);
    expect(passes.splice(0)).toEqual([
      [3, ["section", 1, 0, 0, -3], ["opacity", 1]],
      [6, ["section", 0, 0, 0, 0], ["opacity", 1]],
      [3, ["section", 0, 0, 0, 0], ["opacity", 1]],
    ]);
    // Both caps contribute to depth range only, so even the rear cap at z=-250 is visible.
    const projection: Float32Array | undefined = gl.uniformMatrix4fv.mock.calls.at(-1)?.[2];
    expect(projection?.[10]).toBeCloseTo(-0.0039521, 7);
    expect(gl.bufferData.mock.calls.map(([, data]) => data)).toEqual([
      body.geometry.points,
      body.geometry.triangles,
      cap.points,
      cap.triangles,
      rearCap.points,
      rearCap.triangles,
    ]);
    view.setAppearance({ clip });
    paint();
    expect(passes).toEqual([[3, ["section", 1, 0, 0, -3], ["opacity", 1]]]);
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(4);
    expect(gl.bufferData).toHaveBeenCalledTimes(6);
  } finally {
    view.dispose();
    dispose();
  }
});

test("unindexed and invalid caps do not break the view, and the next valid snapshot can draw", () => {
  const { canvas, gl, status, paint, dispose } = display();
  const view = new Viewport(canvas, { status });
  const points = new Float32Array([0, 0, 0, 0, 20, 0, 20, 0, 0]);
  try {
    view.setAppearance({ caps: [{ points }, { points, triangles: new Uint32Array([0, 1, 3]) }] });
    paint();
    expect(gl.bufferData).not.toHaveBeenCalled();
    expect(gl.drawElements).not.toHaveBeenCalled();
    view.setAppearance({ caps: [{ points, triangles: new Uint32Array([0, 1, 2]) }] });
    paint();
    expect(gl.drawElements).toHaveBeenLastCalledWith(gl.TRIANGLES, 3, gl.UNSIGNED_INT, 0);
    expect(status.mock.calls).toEqual([["ready"]]);
  } finally {
    view.dispose();
    dispose();
  }
});

test("see-through composites surfaces without writing depth, leaves edges solid, and cannot show cached hidden bodies", () => {
  const { canvas, gl, paint, dispose } = display();
  const view = new Viewport(canvas);
  const hidden = { id: bodyId("hidden"), geometry: { ...body.geometry } };
  const cap = { ...body.geometry, triangles: new Uint32Array([0, 1, 2, 0, 2, 1]) };
  const tint = { geometry: hidden.geometry, first: 0, count: 1, color: red, opacity: 0.25 };
  const stroke = { points: new Float32Array(6), color: red, width: 2 };
  const passes: [string, boolean, boolean][] = [];
  let blend = false;
  gl.enable.mockImplementation((flag) => {
    if (flag === gl.BLEND) blend = true;
  });
  gl.disable.mockImplementation((flag) => {
    if (flag === gl.BLEND) blend = false;
  });
  const state = (kind: string) => passes.push([kind, blend, gl.depthMask.mock.calls.at(-1)?.[0] ?? true]);
  gl.drawElements.mockImplementation((_mode, count) => state(count === 6 ? "cap" : "faces"));
  gl.drawArraysInstanced.mockImplementation(() => state("edges"));
  try {
    view.setBodies([body, hidden]);
    paint();
    passes.length = 0;
    view.setBodies([body, { ...hidden, visible: false }]);
    view.setMarks({ strokes: [stroke], tints: [tint] });
    view.setAppearance({ caps: [cap], seeThrough: true });
    paint();
    expect(passes.splice(0)).toEqual([
      ["cap", false, true],
      ["faces", true, false],
      ["edges", false, true],
    ]);
    expect(gl.enable).not.toHaveBeenCalledWith(gl.CULL_FACE);
    expect(gl.blendFuncSeparate).toHaveBeenLastCalledWith(
      gl.ONE_MINUS_DST_COLOR,
      gl.ONE,
      gl.ONE,
      gl.ONE_MINUS_SRC_ALPHA,
    );
    view.setAppearance({});
    paint();
    expect(passes).toEqual([
      ["faces", false, true],
      ["edges", false, true],
    ]);
    expect(gl.bufferData).toHaveBeenCalledTimes(7);
  } finally {
    view.dispose();
    dispose();
  }
});

test("a single translucent body leaves other colored bodies opaque and does not reupload their geometry", () => {
  const { canvas, gl, paint, dispose } = display();
  const view = new Viewport(canvas);
  const marked = { ...body, id: bodyId("marked"), color: red };
  const states: (number | undefined)[] = [];
  gl.drawElements.mockImplementation(() => {
    states.push(gl.uniform1f.mock.calls.findLast(([name]) => name === "opacity")?.[1]);
  });
  try {
    expect(view.setBodies([{ ...body, translucent: true }, marked])).toBe("ready");
    paint();
    expect(states.splice(0)).toEqual([1, 0.22]);
    expect(gl.bufferData).toHaveBeenCalledTimes(2);
    expect(view.setBodies([body, marked])).toBe("ready");
    paint();
    expect(states).toEqual([1, 1]);
    expect(gl.bufferData).toHaveBeenCalledTimes(2);
  } finally {
    view.dispose();
    dispose();
  }
});

test("lines and tints are drawn over the bodies, and only what is new is uploaded", () => {
  const { canvas, gl, paint, dispose } = display();
  const view = new Viewport(canvas);
  try {
    view.setBodies([body]);
    const outline = { points: new Float32Array([0, 0, 0, 3, 4, 0, 3, 4, 0, 3, 4, 5]), color: red, width: 3 };
    const tint = { geometry: body.geometry, first: 0, count: 1, color: red, opacity: 0.25 };
    view.setMarks({ strokes: [outline], tints: [tint] });
    paint();
    expect(gl.bufferData).toHaveBeenCalledTimes(3);
    // Each line has both its ends and how far along the whole it starts.
    expect(gl.bufferData.mock.calls.map(([, data]) => [...data])).toContainEqual([
      ...[0, 0, 0, 3, 4, 0, 0],
      ...[3, 4, 0, 3, 4, 5, 5],
    ]);
    expect(gl.drawArraysInstanced).toHaveBeenLastCalledWith(gl.TRIANGLE_STRIP, 0, 4, 2);
    expect(gl.drawElements).toHaveBeenCalledTimes(2);
    expect(gl.uniform1f.mock.calls).toContainEqual(["opacity", 0.25]);
    expect(gl.uniform1f.mock.calls).toContainEqual(["dash", 0]);

    view.setMarks({ strokes: [{ ...outline, dash: 6 }], tints: [{ ...tint, geometry: { ...body.geometry } }] });
    paint();
    expect(gl.bufferData).toHaveBeenCalledTimes(3);
    expect(gl.uniform1f.mock.calls).toContainEqual(["dash", 6]);
    // A tint over a body that is not in view shows nothing.
    expect(gl.drawElements).toHaveBeenCalledTimes(3);
    expect(gl.deleteBuffer).not.toHaveBeenCalled();
    view.setMarks({ strokes: [], tints: [] });
    paint();
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(1);
  } finally {
    view.dispose();
    dispose();
  }
});

test("no room for the lines is reported like no room for a body", () => {
  const { canvas, gl, status, paint, dispose } = display();
  const view = new Viewport(canvas, { status });
  try {
    gl.createBuffer.mockReturnValueOnce(null);
    view.setMarks({ strokes: [{ points: new Float32Array(6), color: red, width: 3 }], tints: [] });
    paint();
    expect(status.mock.calls).toEqual([["ready"], ["unavailable"]]);
  } finally {
    view.dispose();
    dispose();
  }
});

test("half a renderer is no renderer", () => {
  const { canvas, gl, status, dispose } = display();
  gl.getProgramParameter.mockReturnValueOnce(true).mockReturnValueOnce(false);
  const view = new Viewport(canvas, { status });
  expect(status.mock.calls).toEqual([["unavailable"]]);
  expect(gl.deleteProgram).toHaveBeenCalledTimes(2);
  view.dispose();
  dispose();
});

test("a place on the canvas and a point of the model lead to each other", () => {
  const { canvas, dispose } = display();
  const view = new Viewport(canvas);
  try {
    view.setInsets({ left: 200, bottom: 40 });
    view.setBodies([body]);
    view.reset();
    view.setView("top");
    const { sight } = view;
    const [x, y, depth] = sight.place([30, 0, 1]);
    // The middle of the body is in the middle of the room beside the panel.
    expect(x).toBeCloseTo(550 + 15 * sight.scale, 6);
    expect(y).toBeCloseTo(280 + 10 * sight.scale, 6);
    expect(depth).toBeCloseTo(0.5, 6);
    const under = sight.under(x, y);
    for (const [axis, value] of [30, 0, 0.5].entries()) expect(under[axis]).toBeCloseTo(value, 6);
  } finally {
    view.dispose();
    dispose();
  }
});
