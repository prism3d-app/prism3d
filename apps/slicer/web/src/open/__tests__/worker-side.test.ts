import { expect, spyOn, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { writeArchive } from "@prism3d/shared/archive";
import { readThreeMf } from "@prism3d/shared/three-mf";
import { OpenModel } from "../open-model";
import type { Input } from "../plate-input";
import { type FromWorker, type ToWorker, WorkerSide } from "../worker-side";

const core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02";
const path = "3D/Plate.model";
const mesh = (id: number, faces: string) => `<object id="${id}" name="Block"><mesh><vertices>
  <vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/>
  </vertices><triangles>${faces}</triangles></mesh></object>`;
const resource = mesh(7, '<triangle v1="0" v2="1" v3="2" paint_color="4" paint_seam="C"/>');
const settings = "Metadata/project_settings.config";
const unsupported = "z".repeat(500);

function modelArchive(model: string, extra: Record<string, string>) {
  const files: Record<string, string> = {
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`,
    "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="start" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/${path}"/></Relationships>`,
    [path]: `<model xmlns="${core}">${model}</model>`,
    ...extra,
  };
  return writeArchive(new Map(Object.entries(files).map(([key, text]) => [key, new TextEncoder().encode(text)])));
}

function archive(items: number, resources = resource, extraItems = "") {
  const build = '<item objectid="7" printable="0"/>'.repeat(items) + extraItems;
  const extra: Record<string, string> = { [settings]: JSON.stringify({ [unsupported]: {}, layer_height: "0.2" }) };
  if (!items) extra["Metadata/plate_1.gcode"] = "G1 X0";
  return modelArchive(`<resources>${resources}<unknown/></resources><build>${build}</build>`, extra);
}

async function heldPreparation(copies: number) {
  const file = await modelArchive(
    `<resources>${mesh(7, '<triangle v1="0" v2="1" v3="2"/>')}</resources>
      <build>${'<item objectid="7"/>'.repeat(copies)}</build>`,
    {},
  );
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const preparations: ToWorker["type"][] = [];
  let hold = false;
  class DeferredArchive extends Blob {
    override slice(...args: Parameters<Blob["slice"]>) {
      const part = super.slice(...args);
      if (!hold) return part;
      hold = false;
      const read = part.arrayBuffer.bind(part);
      part.arrayBuffer = async () => {
        started.resolve();
        await release.promise;
        return read();
      };
      return part;
    }
  }
  // Keep the worker's actual asynchronous ZIP preparation, with a controllable Blob read.
  class WorkerPort extends EventTarget {
    readonly #side = new WorkerSide((data) => this.dispatchEvent(new MessageEvent("message", { data })));
    postMessage(message: ToWorker) {
      if (message.type === "prepare-plate" || message.type === "snapshot") preparations.push(message.type);
      void this.#side.receive(message).catch(() => this.dispatchEvent(new Event("error")));
    }
    terminate() {}
  }
  const model = new OpenModel("copies.3mf", new DeferredArchive([await file.arrayBuffer()]), () => new WorkerPort());
  expect(await model.opened).toMatchObject({ status: "ready", format: "3mf" });
  hold = true;
  const pending = model.preparePlate("plate1");
  await started.promise;
  return { model, pending, preparations, release: release.resolve };
}

test.each(["edit", "removal"] as const)(
  "undoing a plate %s lets a fresh server preparation wait on the old 3MF read",
  async (action) => {
    const { model, pending, preparations, release } = await heldPreparation(2_049);
    try {
      if (action === "edit") {
        expect(model.plans.edit("plate1", { materials: [0], layerHeights: [] })).toBe(true);
      } else {
        expect(model.command({ type: "insert-plate", index: 1 })).toBe(true);
        expect(model.command({ type: "remove-plate", plate: "plate1" })).toBe(true);
      }
      expect(model.command({ type: "undo" })).toBe(true);
      const cancel = new AbortController();
      const abandoned = model.preparePlate("plate1", cancel.signal);
      cancel.abort();
      expect(await abandoned).toBeUndefined();
      const retry = model.preparePlate("plate1");
      expect(preparations).toEqual(["prepare-plate"]);
      release();
      expect(await pending).toEqual({ status: "unsupported" });
      const prepared = await retry;
      if (prepared?.status !== "ready") throw new Error(`Retry did not prepare the plate: ${prepared?.status}`);
      expect(prepared.encoding).toBe("three_mf");
      const result = await readThreeMf(prepared.file);
      if (result.status !== "ready") throw new Error(`Retry did not create a readable 3MF: ${result.status}`);
      expect(result.items).toHaveLength(2_049);
      expect(preparations).toEqual(["prepare-plate", "prepare-plate"]);
    } finally {
      release();
      model.close();
    }
  },
);

test("a browser capture can cancel or wait behind a server preparation on the same worker", async () => {
  const { model, pending, preparations, release } = await heldPreparation(2);
  try {
    const selection = { distributionId: "local", key: "first", slots: 1 };
    const adapter = {
      selection,
      limits: { tools: 1, maxInputBytes: 36, features: [] },
      settings: [],
      async validate({ meshes }: Input) {
        return { status: "ready" as const, checked: meshes };
      },
    };
    expect(model.plans.select("plate1", selection)).toBe(true);
    const cancel = new AbortController();
    const abandoned = model.plans.prepare("plate1", adapter, cancel.signal);
    cancel.abort();
    expect(await abandoned).toEqual({ status: "refused", reason: "stale" });

    const capture = model.plans.prepare("plate1", adapter);
    expect(await model.preview("plate1")).toMatchObject({ result: { status: "ready", bodies: [{}, {}] } });
    expect(preparations).toEqual(["prepare-plate"]);
    release();
    expect(await pending).toEqual({ status: "unsupported" });
    expect(await capture).toMatchObject({
      status: "ready",
      checked: new Map([["mesh0", new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer)]]),
    });
    expect(preparations).toEqual(["prepare-plate", "snapshot"]);
  } finally {
    release();
    model.close();
  }
});

test("a Prusa export opens on both authored beds and projects the second part in bed coordinates", async () => {
  const file = await modelArchive(
    `<metadata name="Application">PrusaSlicer-2.9.2</metadata>
    <resources>${mesh(7, '<triangle v1="0" v2="1" v3="2"/>')}</resources>
    <build><item objectid="7"/><item objectid="7" transform="1 0 0 0 1 0 0 0 1 190 40 0"/></build>`,
    {
      "Metadata/Slic3r_PE.config":
        "; generated by PrusaSlicer 2.9.2\n\n; bed_shape = 0x0,120x0,120x160,0x160\n; layer_height = 0.15\n",
    },
  );
  const session = new OpenModel("Prusa project.3mf", new NativeBlob([await file.arrayBuffer()]));
  try {
    expect(await session.opened).toEqual({
      status: "ready",
      format: "3mf",
      plates: [
        { number: 1, name: null, items: 1, outside: 0 },
        { number: 2, name: null, items: 1, outside: 0 },
      ],
      warnings: 0,
      notes: 0,
    });
    const second = session.plates.find(({ sourceNumber }) => sourceNumber === 2)?.id;
    if (!second) throw new Error("Missing second authored plate");
    expect(await session.items(second, 0)).toEqual([{ index: 1, name: "Block", printable: true }]);
    const preview = await session.preview(second);
    if (preview?.result.status !== "ready") throw new Error("Missing plate preview");
    expect(preview.result.bodies.map(({ transform }) => transform?.[3])).toEqual([[10, 40, 0]]);
  } finally {
    session.close();
  }
}, 20_000);

test("only plate counts cross the worker boundary on opening, including a large painted project", async () => {
  const file = new NativeBlob([await (await archive(10_000)).arrayBuffer()]);
  const session = new OpenModel("copies.3mf", file);
  try {
    expect(await session.opened).toEqual({
      status: "ready",
      format: "3mf",
      plates: [{ number: 1, name: null, items: 10_000, outside: 0 }],
      warnings: 3,
      notes: 0,
    });
    const [start, end, warnings] = await Promise.all([
      session.items("plate1", 0),
      session.items("plate1", 9999),
      session.warnings(1),
    ]);
    expect(start).toHaveLength(100);
    expect(end).toEqual([{ index: 9999, name: "Block", printable: false, warning: true }]);
    expect(warnings).toEqual([
      { kind: "paint", path, object: 7, attribute: "paint_seam", count: 1 },
      { kind: "feature", path, feature: "unknown" },
    ]);
    expect(await session.preview("plate1")).toMatchObject({ result: { status: "too-large" } });
    expect(await session.items("plate1", 0)).toHaveLength(100);
  } finally {
    session.close();
  }
}, 20_000);

test("one omitted mesh face marks every assembly using it but not its intact sibling", async () => {
  const face = '<triangle v1="0" v2="1" v3="2"/>';
  const intact = mesh(8, face);
  const damaged = mesh(9, `${face}<triangle v1="0" v2="0" v3="1"/>`);
  const assembly = `<object id="7"><components><component objectid="8"/><component objectid="9"/></components></object>`;
  const file = await archive(2, intact + damaged + assembly, '<item objectid="8"/>');
  const replies: FromWorker[] = [];
  const side = new WorkerSide((reply) => replies.push(reply));
  await side.receive({ type: "open", name: "kit.3mf", file });
  await side.receive({ type: "warnings", id: 1, offset: 0 });
  await side.receive({ type: "items", id: 2, plate: 1, offset: 0 });
  expect(replies[1]).toEqual({
    type: "warnings",
    id: 1,
    rows: [
      { kind: "settings", key: "z".repeat(256), path: settings },
      { kind: "collapsed", path, object: 9, count: 1 },
      { kind: "feature", path, feature: "unknown" },
    ],
  });
  expect(replies[2]).toEqual({
    type: "items",
    id: 2,
    rows: [
      { index: 0, name: null, printable: false, warning: true },
      { index: 1, name: null, printable: false, warning: true },
      { index: 2, name: "Block", printable: true },
    ],
  });
});

test("the plate projection shares repeated geometry and does not clone raw 3MF paint", async () => {
  const replies: FromWorker[] = [];
  const side = new WorkerSide((reply) => replies.push(structuredClone(reply)));
  await side.receive({ type: "open", name: "copies.3mf", file: await archive(2) });
  await side.receive({ type: "preview", plate: 1, id: 1 });
  const preview = replies.at(-1);
  if (preview?.type !== "preview" || preview.result.status !== "ready") throw new Error("Missing plate preview");
  const [first, second] = preview.result.bodies;
  expect(first?.id).not.toBe(second?.id);
  expect(first?.geometry).toBe(second?.geometry);
  expect(Object.keys(first?.geometry ?? {})).toEqual(["points", "triangles"]);
  expect(preview.settings.process).toBe("0.2 mm · From file");
  await side.receive({ type: "preview", plate: 2, id: 2 });
  expect(replies.at(-1)).toMatchObject({ id: 2, result: { status: "unavailable" } });
});

test("a new empty plate has framing but does not borrow the imported plate's geometry", async () => {
  const replies: FromWorker[] = [];
  const side = new WorkerSide((reply) => replies.push(reply));
  await side.receive({ type: "open", name: "copies.3mf", file: await archive(2) });
  await side.receive({ type: "preview", plate: null, id: 1 });
  expect(replies.at(-1)).toMatchObject({
    type: "preview",
    id: 1,
    result: {
      status: "ready",
      bodies: [],
      area: [
        [-0.15, -0.15, 0],
        [1.15, 1.15, 0],
      ],
    },
  });
});

test.each([new RangeError("copy capacity"), new Error("copy refused")])(
  "preview copy failure is local to the view: %s",
  async (error) => {
    const replies: FromWorker[] = [];
    const side = new WorkerSide((reply) => {
      if (reply.type === "preview" && reply.result.status === "ready") throw error;
      replies.push(reply);
    });
    await side.receive({ type: "open", name: "copies.3mf", file: await archive(2) });
    await side.receive({ type: "preview", plate: 1, id: 1 });
    expect(replies.at(-1)).toMatchObject({
      id: 1,
      result: { status: error instanceof RangeError ? "too-large" : "unavailable" },
    });
    await side.receive({ type: "items", plate: 1, id: 2, offset: 0 });
    expect(replies.at(-1)).toMatchObject({ type: "items", id: 2, rows: [{ index: 0 }, { index: 1 }] });
  },
);

test("the draw budget refuses a plate without affecting its part list", async () => {
  const replies: FromWorker[] = [];
  const side = new WorkerSide((reply) => replies.push(reply));
  await side.receive({ type: "open", name: "copies.3mf", file: await archive(2049) });
  await side.receive({ type: "preview", plate: 1, id: 1 });
  expect(replies.at(-1)).toMatchObject({ type: "preview", result: { status: "too-large" } });
  await side.receive({ type: "items", id: 2, plate: 1, offset: 2048 });
  expect(replies.at(-1)).toMatchObject({ type: "items", rows: [{ index: 2048 }] });
});

test("part and warning pages are bounded even with long source fields", async () => {
  const replies: FromWorker[] = [];
  const side = new WorkerSide((reply) => replies.push(reply));
  await side.receive({ type: "open", name: "plates.3mf", file: await archive(101) });
  await side.receive({ type: "items", plate: 1, offset: 100, id: 4 });
  await side.receive({ type: "warnings", offset: 0, id: 5 });
  expect(replies[0]).toMatchObject({ result: { format: "3mf", warnings: 3 } });
  expect(replies[1]).toEqual({
    type: "items",
    id: 4,
    rows: [{ index: 100, name: "Block", printable: false, warning: true }],
  });
  expect(replies[2]).toEqual({
    type: "warnings",
    id: 5,
    rows: [
      { kind: "settings", key: "z".repeat(256), path: settings },
      { kind: "paint", path, object: 7, attribute: "paint_seam", count: 1 },
      { kind: "feature", path, feature: "unknown" },
    ],
  });
});

test("a toolpath-only package never creates editable plate data", async () => {
  const replies: FromWorker[] = [];
  const side = new WorkerSide((reply) => replies.push(reply));
  await side.receive({ type: "open", name: "sliced.3mf", file: await archive(0) });
  expect(replies).toEqual([{ type: "opened", result: { status: "sliced" } }]);
  await expect(side.receive({ type: "items", id: 2, plate: 1, offset: 0 })).rejects.toThrow();
});

test("the worker entry point reports a capacity problem without diagnosing the cause of a RangeError", async () => {
  class Broken extends Blob {
    override slice() {
      return this;
    }
    override arrayBuffer(): Promise<ArrayBuffer> {
      return Promise.reject(new RangeError("read exceeded a browser limit"));
    }
  }
  // The test process shares self with other workers. Never register or dispatch this worker's messages there.
  const inbox = new EventTarget();
  const hook = spyOn(self, "addEventListener").mockImplementation(inbox.addEventListener.bind(inbox));
  let sent = Promise.withResolvers<FromWorker>();
  const send = spyOn(self, "postMessage").mockImplementation((message: FromWorker) => sent.resolve(message));
  try {
    await import("../model.worker");
    const replies: FromWorker[] = [];
    for (const name of ["mesh.stl", "part.cad", "plate.3mf"]) {
      sent = Promise.withResolvers<FromWorker>();
      const data: ToWorker = { type: "open", name, file: new Broken(["x".repeat(1024)]) };
      inbox.dispatchEvent(new MessageEvent("message", { data }));
      replies.push(await sent.promise);
    }
    expect(replies).toEqual([
      { type: "opened", result: { status: "capacity" } },
      { type: "opened", result: { status: "capacity" } },
      { type: "opened", result: { status: "capacity" } },
    ]);
    sent = Promise.withResolvers<FromWorker>();
    const data: ToWorker = { type: "open", name: "retry.3mf", file: await archive(1) };
    inbox.dispatchEvent(new MessageEvent("message", { data }));
    expect(await sent.promise).toMatchObject({ type: "opened", result: { status: "ready", format: "3mf" } });
  } finally {
    hook.mockRestore();
    send.mockRestore();
  }
});
