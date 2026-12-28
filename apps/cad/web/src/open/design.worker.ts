import wasm from "occt-wasm/dist/occt-wasm.wasm?url&no-inline";
import { discardSaved, keepDraft } from "../drafts/drafts";
import { OcctEngine } from "../engine/occt";
import { STEP_TYPES } from "../step-types";
import { type ToWorker, WorkerSide } from "./worker-side";

const side = new WorkerSide({
  types: STEP_TYPES,
  start: () => OcctEngine.start(new URL(wasm, import.meta.url)),
  keep: keepDraft,
  discard: discardSaved,
  send: (message) => self.postMessage(message),
  // The page shows what the person needs to know. An error event here would end the worker's open design.
  onFault: (error) => console.error(error),
});

self.addEventListener("message", ({ data }: MessageEvent<ToWorker>) => side.receive(data));
