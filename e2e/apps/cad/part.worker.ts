import { StepTypes } from "../../../apps/cad/web/src/design/step-types";
import { discardSaved, keepDraft } from "../../../apps/cad/web/src/drafts/drafts";
import { OcctEngine } from "../../../apps/cad/web/src/engine/occt";
import { type ToWorker, WorkerSide } from "../../../apps/cad/web/src/open/worker-side";
import { followMemory } from "./memory";
import { steps } from "./steps";

const wasm = "../../../apps/cad/web/node_modules/occt-wasm/dist/occt-wasm.wasm";

followMemory();

const side = new WorkerSide({
  types: new StepTypes(steps),
  start: () => OcctEngine.start(new URL(wasm, import.meta.url)),
  keep: keepDraft,
  discard: discardSaved,
  send: (message) => self.postMessage(message),
  onFault: (error) => console.error(error),
});

self.addEventListener("message", ({ data }: MessageEvent<ToWorker>) => side.receive(data));
