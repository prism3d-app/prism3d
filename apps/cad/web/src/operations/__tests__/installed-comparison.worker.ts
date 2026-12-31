import wasm from "occt-wasm/dist/occt-wasm.wasm?url&no-inline";
import { buildStep } from "../../build/build-step";
import { evaluationEnvelope } from "../../design/evaluation";
import { StepTypes } from "../../design/step-types";
import { discardSaved, keepDraft } from "../../drafts/drafts";
import { OcctEngine } from "../../engine/occt";
import { type ToWorker, WorkerSide } from "../../open/worker-side";

const evaluation = buildStep({
  ...evaluationEnvelope,
  run({ recipe, sources }, site) {
    if (!site.attachment(recipe) || sources.length !== 1 || !site.attachment(sources[0] ?? "")) {
      throw new Error("Missing fixture evaluation attachments");
    }
    // Both fixture providers return the same 2 mm cube, in different triangle orders.
    const vertices = [
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 2],
    ] as const;
    const shape = site.engine.extrude(
      site.step,
      {
        plane: "xy",
        offset: 0,
        curves: vertices.map((from, at) => ({
          kind: "line",
          item: `edge_${at}`,
          from,
          to: vertices[(at + 1) % vertices.length] ?? from,
        })),
      },
      2,
    );
    return { bodies: new Map([[`${site.step}/1`, shape]]) };
  },
});

const side = new WorkerSide({
  types: new StepTypes([evaluation]),
  start: () => OcctEngine.start(new URL(wasm, import.meta.url)),
  keep: keepDraft,
  discard: discardSaved,
  send: (message) => self.postMessage(message),
  onFault: (error) => console.error(error),
});

self.addEventListener("message", ({ data }: MessageEvent<ToWorker>) => side.receive(data));
