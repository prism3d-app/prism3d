import { expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { referenceVolume, type ValidationVolume } from "../../physical-target/reference-volume";
import type { EditorPlateId } from "../editor-document";
import { OpenModel } from "../open-model";
import { partKey } from "../part-placements";
import type { Input } from "../plate-input";
import { type FromWorker, type ToWorker, WorkerSide } from "../worker-side";

const base = { source: 0, plate: 1, index: 0 };
const volume = referenceVolume;
const larger: ValidationVolume = {
  kind: "target",
  name: "Synthetic tall target",
  volume: { ...referenceVolume.volume, heightMm: 300 },
};
const plate = "plate1";

function mesh({ name = "Box.stl", x = 260, z = 1 } = {}) {
  return new File(
    [
      `solid Box
facet normal 0 0 1
outer loop
vertex ${x} 10 0
vertex ${x + 10} 20 0
vertex ${x} 30 ${z}
endloop
endfacet
endsolid Box`,
    ],
    name,
  );
}

class ModelPort extends EventTarget {
  readonly requests: ToWorker[] = [];
  holdFit = false;
  fitReply: (() => void) | undefined;
  readonly side = new WorkerSide((data) => {
    if (data.type === "fit" && this.holdFit) {
      this.holdFit = false;
      this.fitReply = () => this.reply(data);
    } else this.reply(data);
  });

  reply(data: FromWorker) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  postMessage(message: ToWorker) {
    this.requests.push(message);
    void this.side.receive(message).catch(() => this.dispatchEvent(new Event("error")));
  }
  terminate() {}
}

async function opened(file = mesh()) {
  const port = new ModelPort();
  const source = new NativeBlob([await file.arrayBuffer()]);
  const model = new OpenModel(file.name, source, () => port);
  expect(await model.opened).toMatchObject({ status: "ready" });
  return { port, model };
}

const outside = async (model: OpenModel, id: EditorPlateId = plate, input = volume) =>
  (await model.parts.volume.check(id, input).result)?.outside.map(({ part }) => part);

async function sceneOf(model: OpenModel) {
  const scene = (await model.preview(plate))?.result;
  if (scene?.status !== "ready") throw new Error("Missing placed model");
  return scene;
}

test("a stale fit cannot admit an edit even after undo returns the original membership", async () => {
  const { model, port } = await opened();
  try {
    const placement = model.parts.placement.begin(plate, await sceneOf(model), new Set([partKey(base)]));
    port.holdFit = true;
    const stale = model.parts.volume.check(plate, volume);
    expect(model.parts.volume.check(plate, volume)).toBe(stale);
    const preparing = model.preparePlate(plate, undefined, volume);
    expect(placement?.commit({ type: "translate", deltaMm: [2, 0, 0] })).toBe(true);
    expect(await outside(model)).toEqual([base]);
    expect(model.command({ type: "undo" })).toBe(true);
    expect(await outside(model)).toEqual([]);
    port.fitReply?.();
    expect(stale.current()).toBe(false);
    expect(await preparing).toEqual({ status: "unsupported" });
    expect(port.requests.filter(({ type }) => type === "prepare-plate")).toEqual([]);
    expect(await model.preparePlate(plate, undefined, volume)).toMatchObject({ status: "ready" });
    expect(model.command({ type: "redo" })).toBe(true);
    expect(await model.preparePlate(plate, undefined, volume)).toEqual({ status: "outside-volume" });
  } finally {
    model.close();
  }
});

test("checks copied, moved and added occurrences on their current plate, not their source", async () => {
  const { model } = await opened();
  try {
    expect(model.command({ type: "insert-plate", index: 1 })).toBe(true);
    const keys = new Set([partKey(base)]);
    const copy = model.parts.placement.beginCopy(plate, await sceneOf(model), keys)?.preview(1);
    expect(copy?.apply()).toBe(true);
    const ref = { ...base, copy: 1 };
    expect(await outside(model)).toEqual([ref]);

    const row = (await model.items(plate, 0))?.find((item) => item.ref?.copy);
    if (!row?.ref) throw new Error("Missing moved copy");
    expect(model.parts.beginMove(plate, row.ref)?.("plate2")?.apply()).toBe("plate2");
    expect(await outside(model)).toEqual([]);
    expect(await outside(model, "plate2")).toEqual([ref]);

    const added = await model.parts.stage(
      "plate2",
      mesh({ x: 10, z: 280, name: "Tall.stl" }),
      new AbortController().signal,
    );
    expect(added.accept?.()).toBe(true);
    const staged = { source: 1, plate: 1, index: 0 };
    expect(await outside(model, "plate2")).toEqual([ref, staged]);
    expect(await outside(model, "plate2", larger)).toEqual([ref]);
    expect(model.command({ type: "undo" })).toBe(true);
    expect(await outside(model, "plate2")).toEqual([ref]);
    expect(model.command({ type: "redo" })).toBe(true);
    expect(await outside(model, "plate2")).toEqual([ref, staged]);
  } finally {
    model.close();
  }
});

test("the current volume, not a previous target's result, controls native and browser preparation", async () => {
  const { model, port } = await opened(mesh({ x: 10, z: 280 }));
  try {
    expect(await model.preparePlate(plate, undefined, volume)).toEqual({ status: "outside-volume" });
    const unknown = model.parts.volume.check(plate, null);
    expect(await unknown.result).toBeUndefined();
    expect(await model.preparePlate(plate, undefined, null)).toMatchObject({ status: "ready" });
    expect(await model.preparePlate(plate, undefined, larger)).toMatchObject({ status: "ready" });
    expect(unknown.current()).toBe(false);

    const selection = { distributionId: "test", key: "tall", slots: 1 };
    const validated: Input[] = [];
    const adapter = {
      selection,
      limits: { tools: 1, maxInputBytes: 36, features: [] },
      settings: [],
      async validate(input: Input) {
        validated.push(input);
        return { status: "ready" as const, checked: input };
      },
    };
    expect(model.plans.edit(plate, { materials: [0], layerHeights: [] })).toBe(true);
    expect(model.plans.select(plate, selection)).toBe(true);
    expect(await model.plans.prepare(plate, { ...adapter, volume })).toEqual({
      status: "refused",
      reason: "outside-volume",
    });
    expect(port.requests.filter(({ type }) => type === "snapshot")).toEqual([]);
    expect(validated).toEqual([]);
    expect(await model.plans.prepare(plate, { ...adapter, volume: larger })).toMatchObject({ status: "ready" });
    expect(validated).toHaveLength(1);
  } finally {
    model.close();
  }
});
