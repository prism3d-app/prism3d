import { expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { type Bounds, bodyId } from "@prism3d/shared/viewport";
import { IDENTITY } from "../../../../../../shared/web/src/viewport/geometry";
import { referenceVolume } from "../../physical-target/reference-volume";
import { EditorDocument } from "../editor-document";
import { fillDraft } from "../model-fill";
import type { PlacementScene } from "../model-placement";
import { OpenModel } from "../open-model";
import { partKey } from "../part-placements";
import { type FromWorker, type ToWorker, WorkerSide } from "../worker-side";

const part = { source: 0, plate: 1, index: 0 } as const;
const volume = referenceVolume.volume;
const bounds: Bounds = [
  [0, 0, 0],
  [120, 120, 0],
];

class Port extends EventTarget {
  #worker = new WorkerSide((data: FromWorker) => this.dispatchEvent(new MessageEvent("message", { data })));
  postMessage(message: ToWorker) {
    void this.#worker.receive(message).catch(() => this.dispatchEvent(new Event("error")));
  }
  terminate() {}
}

test("Fill through the worker previews the exact copies that one history edit saves", async () => {
  const input = new NativeBlob([
    "solid Fixture\nfacet normal 0 0 1\nouter loop\nvertex 0.5 1 0\nvertex 120.5 1 0\nvertex 0.5 121 0\nendloop\nendfacet\nendsolid",
  ]);
  const model = new OpenModel("Fixture.stl", input, () => new Port());
  try {
    expect(await model.opened).toMatchObject({ status: "ready" });
    const scene = (await model.preview("plate1"))?.result;
    if (scene?.status !== "ready") throw new Error("Missing preview");
    const session = model.parts.placement.fill("plate1", scene, new Set([partKey(part)]), volume);
    if (session?.status !== "ready") throw new Error("Missing Fill session");
    const draft = await session.run();
    if (!draft) throw new Error("No proposed copies");
    expect(draft.count).toBe(3);
    expect(draft.bed).toEqual(volume.outlineMm);
    expect(draft.bodies.at(-1)?.geometry.lines).toBe(true);
    const transforms = draft.bodies
      .filter((body) => !body.geometry.lines)
      .map(({ transform }) => transform ?? IDENTITY);
    expect(model.plates[0]?.items).toBe(1);
    expect(model.history.undo).toBe(false);
    expect(draft.apply()).toBe(true);
    expect(draft.apply()).toBe(false);
    expect(model.parts.membership("plate1")?.placements?.map(({ transform }) => transform)).toEqual(transforms);
    const saved = await model.writeEditable();
    if (saved.status !== "ready") throw new Error("Fill did not save");
    const reopened = new OpenModel("Filled.3mf", saved.file, () => new Port());
    try {
      expect(await reopened.opened).toMatchObject({ status: "ready" });
      expect(reopened.plates.map(({ items }) => items)).toEqual([4]);
    } finally {
      reopened.close();
    }
    expect(model.command({ type: "undo" })).toBe(true);
    expect(model.plates[0]?.items).toBe(1);
  } finally {
    model.close();
  }
});

test("the draw limit keeps a verified prefix and invalid source placements produce no preview", () => {
  const document = new EditorDocument(
    () => true,
    () => {},
  );
  document.open([{ number: 1, name: "Plate" }]);
  const geometry = { points: new Float32Array([0, 0, 0, 120, 0, 0, 0, 120, 0]) };
  const source = { part, bounds, name: "Main", start: 0, end: 1, transform: IDENTITY };
  const scene: PlacementScene = {
    status: "ready",
    area: bounds,
    bed: volume.outlineMm,
    occurrences: [source],
    bodies: Array.from({ length: 2_044 }, (_, index) => ({ id: bodyId(`source:${index}`), geometry })),
  };
  const proposal = {
    limited: false,
    copies: [
      { part, deltaMm: [122, 0] },
      { part, deltaMm: [0, 122] },
    ],
  } as const;
  expect(fillDraft(document, "plate1", scene, [source], proposal, volume, () => true)).toMatchObject({
    count: 1,
    limited: true,
  });
  expect(fillDraft(document, "plate1", scene, [], proposal, volume, () => true)).toBeUndefined();
  const invalid = { limited: false, copies: [{ part, deltaMm: [Infinity, 0] as const }] };
  expect(fillDraft(document, "plate1", scene, [source], invalid, volume, () => true)).toBeUndefined();
  expect(document.history.undo).toBe(false);
});
