import { buildStep, type Site } from "../../../apps/cad/web/src/build/build-step";
import { StepTypes } from "../../../apps/cad/web/src/design/step-types";
import { discardSaved, keepDraft } from "../../../apps/cad/web/src/drafts/drafts";
import { OcctEngine } from "../../../apps/cad/web/src/engine/occt";
import { type ToWorker, WorkerSide } from "../../../apps/cad/web/src/open/worker-side";

const wasm = "../../../apps/cad/web/node_modules/occt-wasm/dist/occt-wasm.wasm";

const fields = { size: { kind: "formula", of: "length" } } as const;

function block({ size }: { readonly size: number }, { engine, step, bodies }: Site) {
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
}

/** Stand-ins for the steps that the modeling features will add. The slow one is as busy as a detailed part. */
const steps = [
  buildStep({ type: "block", version: 1, fields, run: block }),
  buildStep({
    type: "slow",
    version: 1,
    fields,
    run: (input, site) => {
      const until = performance.now() + 500;
      while (performance.now() < until);
      return block(input, site);
    },
  }),
];

const side = new WorkerSide({
  types: new StepTypes(steps),
  start: () => OcctEngine.start(new URL(wasm, import.meta.url)),
  keep: keepDraft,
  discard: discardSaved,
  send: (message) => self.postMessage(message),
  onFault: (error) => console.error(error),
});

self.addEventListener("message", ({ data }: MessageEvent<ToWorker>) => side.receive(data));
