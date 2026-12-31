import { EditorDocument, type EditorPlateId } from "../../open/editor-document";
import { PlatePlans } from "../../open/plate-plans";
import { describeLocal } from "../plate";
import { LocalPreview } from "../preview";
import { description, job } from "./metadata";

const part = {
  id: "part",
  mesh: "triangle",
  kind: "solid",
  material: 0,
  transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0],
  paint: [],
};

export function previewFixture(changed = () => {}) {
  const document = new EditorDocument(
    () => true,
    () => {},
  );
  document.open([
    { number: 1, name: null },
    { number: 2, name: null },
  ]);
  const plans = new PlatePlans(undefined, document, async (plate) => {
    const objects = [{ id: "object", parts: [part] }];
    const triangle = new Float32Array([1, 2, 3, plate === "plate1" ? 10 : 20, 2, 3, 1, 8, 3]);
    return {
      plate: JSON.stringify({ id: plate, units: "mm", materials: [0], objects, layerHeights: [] }),
      meshes: new Map([["triangle", new Uint8Array(triangle.buffer)]]),
    };
  });
  const preview = new LocalPreview(plans, changed);
  async function slice(plate: EditorPlateId, format = "gcode", maxOutputBytes = 128) {
    const selection = { ...description.selection, format };
    const engine = await describeLocal({ ...description, selection, maxOutputBytes });
    if (engine.status !== "ready") throw new Error(engine.reason);
    plans.select(plate, engine.selection);
    const cancel = new AbortController();
    const session = new AbortController();
    const options = job(engine.selection);
    const complete = await engine.slice(plans, plate, {
      ...options,
      lifetime: session.signal,
      cancel: cancel.signal,
      source: () => ({
        ...options.source(),
        worker: async () => new Worker(new URL("./text.worker.ts", import.meta.url), { type: "module" }),
      }),
    });
    if (complete.status !== "complete") throw new Error(complete.reason);
    return { complete, cancel, session };
  }
  return { plans, preview, slice };
}
