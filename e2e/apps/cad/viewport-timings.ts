import type { BodyId } from "../../../shared/web/src/viewport";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";

function nextMessage(worker: Worker) {
  return new Promise<unknown>((done, fail) => {
    worker.addEventListener("message", (event) => done(event.data), { once: true });
    worker.addEventListener("error", fail, { once: true });
  });
}

function drawable(value: unknown) {
  if (!value || typeof value !== "object") throw new Error("Missing mesh");
  if (!("points" in value) || !(value.points instanceof Float32Array)) throw new Error("Missing mesh points");
  if (!("triangles" in value) || !(value.triangles instanceof Uint32Array)) throw new Error("Missing mesh indices");
  if (!("sentAt" in value) || typeof value.sentAt !== "number") throw new Error("Missing mesh timestamp");
  return { points: value.points, triangles: value.triangles, sentAt: value.sentAt };
}

const frame = () => new Promise<number>((done) => requestAnimationFrame(done));

async function turn(canvas: HTMLCanvasElement, until: () => boolean) {
  let previous = await frame();
  const gaps: number[] = [];
  while (gaps.length < 16 && !until()) {
    canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    const now = await frame();
    gaps.push(now - previous);
    previous = now;
  }
  return gaps;
}

export async function measure(view: ViewportView, worker: Worker, id: BodyId, rings: number) {
  const canvas = view.querySelector("canvas");
  if (!canvas) throw new Error("Missing canvas");
  const gl = canvas.getContext("webgl2");
  if (!gl) throw new Error("Missing WebGL2");
  const rendererInfo = gl.getExtension("WEBGL_debug_renderer_info");
  const renderer = rendererInfo ? String(gl.getParameter(rendererInfo.UNMASKED_RENDERER_WEBGL)) : "not reported";
  const received = nextMessage(worker);
  worker.postMessage({ type: "mesh", rings });
  const { points, triangles, sentAt } = drawable(await received);
  const start = performance.now();
  const transferMs = performance.timeOrigin + start - sentAt;
  view.bodies = [{ id, geometry: { points, triangles } }];
  await view.updateComplete;
  view.fit();
  await frame();
  await frame();
  const sceneToFrameMs = performance.now() - start;
  const idle = await turn(canvas, () => false);

  const building = nextMessage(worker);
  worker.postMessage({ type: "build" });
  if ((await building) !== "building") throw new Error("The producer did not begin");
  const before = view.camera;
  let done = false;
  const finished = nextMessage(worker).then(() => {
    done = true;
  });
  const busy = await turn(canvas, () => done);
  const turnedWhileBuilding = busy.length > 0 && before !== view.camera;
  await finished;
  return { renderer, transferMs, sceneToFrameMs, idle, busy, turnedWhileBuilding, triangles: triangles.length / 3 };
}
