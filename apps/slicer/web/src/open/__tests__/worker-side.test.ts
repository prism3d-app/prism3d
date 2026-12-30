import { expect, spyOn, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { writeArchive } from "@prism3d/shared/archive";
import { OpenModel } from "../open-model";
import { type FromWorker, type ToWorker, WorkerSide } from "../worker-side";

const core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02";
const path = "3D/Plate.model";
const mesh = (id: number, faces: string) => `<object id="${id}" name="Block"><mesh><vertices>
  <vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/>
  </vertices><triangles>${faces}</triangles></mesh></object>`;
const resource = mesh(7, '<triangle v1="0" v2="1" v3="2" paint_color="4" paint_seam="C"/>');
const settings = "Metadata/project_settings.config";
const unsupported = "z".repeat(500);

function archive(items: number, resources = resource, extraItems = "") {
  const build = '<item objectid="7" printable="0"/>'.repeat(items) + extraItems;
  const files: Record<string, string> = {
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`,
    "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="start" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/${path}"/></Relationships>`,
    [path]: `<model xmlns="${core}"><resources>${resources}<unknown/></resources><build>${build}</build></model>`,
    [settings]: JSON.stringify({ [unsupported]: {}, layer_height: "0.2" }),
  };
  if (!items) files["Metadata/plate_1.gcode"] = "G1 X0";
  return writeArchive(new Map(Object.entries(files).map(([key, text]) => [key, new TextEncoder().encode(text)])));
}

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
      session.items(1, 0),
      session.items(1, 9999),
      session.warnings(1),
    ]);
    expect(start).toHaveLength(100);
    expect(end).toEqual([{ index: 9999, name: "Block", printable: false, warning: true }]);
    expect(warnings).toEqual([
      { kind: "paint", path, object: 7, attribute: "paint_seam", count: 1 },
      { kind: "feature", path, feature: "unknown" },
    ]);
    expect(await session.preview(1)).toMatchObject({ result: { status: "too-large" } });
    expect(await session.items(1, 0)).toHaveLength(100);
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
