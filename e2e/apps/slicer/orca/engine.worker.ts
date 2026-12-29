import { create, encoded } from "virtual:stock-u1";
import { MAX_OUTPUT_BYTES, validMesh } from "./limits";

async function run(points: unknown) {
  if (!validMesh(points)) return self.postMessage("invalid");
  const loading = ORCA_MEASURED ? performance.now() : 0;
  const binary = atob(encoded);
  const wasmBinary = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) wasmBinary[i] = binary.charCodeAt(i);
  // No URL resolution relative to the worker's blob: the bytes are already here.
  const engine = await create({ wasmBinary, locateFile: () => "browser.wasm" });
  engine.HEAPU8.set(new Uint8Array(points.buffer, points.byteOffset, points.byteLength), engine._mesh());
  // The only callback while this synchronous call runs is numeric progress.
  const ready = ORCA_MEASURED ? performance.now() : 0;
  let length: number;
  try {
    length = engine._slice(points.length / 9);
  } finally {
    if (ORCA_MEASURED) {
      self.postMessage({
        loadMs: ready - loading,
        sliceMs: performance.now() - ready,
        heapBytes: engine.HEAPU8.byteLength,
      });
    }
  }
  if (length <= 0 || length > MAX_OUTPUT_BYTES) return self.postMessage("failed");
  const start = engine._gcode();
  // Memory may have grown. Take one owned copy, never transfer the live heap.
  const bytes = engine.HEAPU8.slice(start, start + length);
  if (bytes.length !== length) return self.postMessage("failed");
  self.postMessage(bytes.buffer, { transfer: [bytes.buffer] });
}

self.addEventListener(
  "message",
  ({ data }: MessageEvent<unknown>) => {
    void run(data).catch(() => self.postMessage("unavailable"));
  },
  { once: true },
);
