import { render } from "lit";
import { ToolpathPreview } from "../../../../apps/slicer/web/src/elements/page/toolpath-preview";
import { parseToolpath } from "../../../../apps/slicer/web/src/toolpath/parse";
import { ViewportView } from "../../../../shared/web/src/viewport/surface";
import "../../../../shared/web/tokens.css";
import "../../../../shared/web/src/viewport/surface.css";
import EngineWorker from "./engine.worker?worker&inline";
import { checkedMesh } from "./input";
import { MAX_OUTPUT_BYTES } from "./limits";

const TIME_LIMIT_MS = 60_000;

function control<T extends HTMLElement>(selector: string) {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Missing fixture control: ${selector}`);
  return element;
}

customElements.define("viewport-view", ViewportView);
const picker = control<HTMLInputElement>("input");
const slice = control<HTMLButtonElement>("#slice");
const cancel = control<HTMLButtonElement>("#cancel");
const progress = control<HTMLProgressElement>("progress");
const download = control<HTMLAnchorElement>("a");
const status = control<HTMLOutputElement>("output");
const stage = control("slicer-page");
let mesh: Float32Array | undefined;
let active: Worker | undefined;
let deadline: number | undefined;

function discard() {
  if (download.hasAttribute("href")) URL.revokeObjectURL(download.href);
  download.removeAttribute("href");
  download.hidden = true;
  render(null, stage);
  progress.value = 0;
}

function finish(message: string) {
  active?.terminate();
  active = undefined;
  clearTimeout(deadline);
  cancel.disabled = true;
  slice.disabled = !mesh;
  picker.disabled = false;
  status.value = message;
}

function preview(buffer: ArrayBuffer) {
  if (ORCA_MEASURED) performance.mark("preview", { detail: buffer.byteLength });
  // Test the existing stock projection only on the pinned worker's output.
  // This fixture is not a server result and never registers an engine or saves a recipe.
  const result = parseToolpath(new Uint8Array(buffer), "server-orca-u1");
  if (result.status !== "toolpath") return finish("Invalid toolpath");
  const view = new ToolpathPreview(result.path);
  view.attach(new ViewportView());
  const update = () => render(view.render(update), stage);
  update();
  download.href = URL.createObjectURL(new Blob([buffer], { type: "application/octet-stream" }));
  download.hidden = false;
  progress.value = 100;
  finish("Local slice complete");
}

function measurement(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function timing(data: unknown) {
  if (!data || typeof data !== "object") return;
  if (!("loadMs" in data && "sliceMs" in data && "heapBytes" in data)) return;
  const { loadMs, sliceMs, heapBytes } = data;
  return [loadMs, sliceMs, heapBytes].every(measurement) ? { loadMs, sliceMs, heapBytes } : undefined;
}

function receive(data: unknown) {
  const detail = ORCA_MEASURED && timing(data);
  if (detail) {
    performance.mark("engine", { detail });
    return;
  }
  if (typeof data === "number" && Number.isInteger(data) && data > progress.value && data < 100) {
    progress.value = data;
    status.value = `Slicing locally: ${data}%`;
    return;
  }
  if (data instanceof ArrayBuffer && data.byteLength > 0 && data.byteLength <= MAX_OUTPUT_BYTES) {
    preview(data);
    return;
  }
  finish(data === "unavailable" ? "Engine unavailable" : "Local slice failed");
}

function start() {
  if (!mesh || active) return;
  discard();
  slice.disabled = true;
  picker.disabled = true;
  cancel.disabled = false;
  status.value = "Starting local engine";
  try {
    const worker = new EngineWorker();
    active = worker;
    deadline = window.setTimeout(() => finish("Local slice timed out"), TIME_LIMIT_MS);
    worker.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (active === worker) receive(data);
    };
    worker.onerror = worker.onmessageerror = () => {
      if (active === worker) finish("Engine unavailable");
    };
    // Structured clone, not transfer: terminating this worker must leave the model intact.
    worker.postMessage(mesh);
  } catch {
    finish("Engine unavailable");
  }
}

picker.onchange = async () => {
  discard();
  mesh = undefined;
  slice.disabled = true;
  picker.disabled = true;
  status.value = "Checking model";
  const file = picker.files?.[0];
  if (ORCA_MEASURED) performance.mark("checking");
  if (file) mesh = await checkedMesh(file);
  if (ORCA_MEASURED) performance.mark("checked", { detail: mesh?.byteLength });
  finish(mesh ? "Model ready" : "Invalid or unsupported model");
};
slice.onclick = start;
cancel.onclick = () => finish("Cancelled");
window.addEventListener("pagehide", () => {
  finish("Stopped");
  discard();
});
status.value = "Choose a model";
