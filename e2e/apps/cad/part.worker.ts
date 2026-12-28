import { buildStep } from "../../../apps/cad/web/src/build/build-step";
import { StepTypes } from "../../../apps/cad/web/src/design/step-types";
import { discardSaved, keepDraft } from "../../../apps/cad/web/src/drafts/drafts";
import { OcctEngine } from "../../../apps/cad/web/src/engine/occt";
import { type ToWorker, WorkerSide } from "../../../apps/cad/web/src/open/worker-side";

const wasm = "../../../apps/cad/web/node_modules/occt-wasm/dist/occt-wasm.wasm";

/** A stand-in for the steps that the modeling features will add. */
const block = buildStep({
  type: "block",
  version: 1,
  fields: { size: { kind: "formula", of: "length" } },
  run: ({ size }, { engine, step, bodies }) => {
    const corners = [
      [0, 0],
      [size, 0],
      [size, size],
      [0, size],
    ] as const;
    const curves = corners.map((from, at) => ({
      item: `side_${at + 1}`,
      kind: "line" as const,
      from,
      to: corners[(at + 1) % corners.length] ?? from,
    }));
    const body = engine.extrude(step, { plane: "xy", offset: 0, curves }, size);
    return { bodies: new Map(bodies).set(`${step}/1`, body) };
  },
});

const side = new WorkerSide({
  types: new StepTypes([block]),
  start: () => OcctEngine.start(new URL(wasm, import.meta.url)),
  keep: keepDraft,
  discard: discardSaved,
  send: (message) => self.postMessage(message),
  onFault: (error) => console.error(error),
});

self.addEventListener("message", ({ data }: MessageEvent<ToWorker>) => side.receive(data));
