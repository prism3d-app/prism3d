import { expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { writeArchive } from "@prism3d/shared/archive";
import { digestOf, writeResult } from "@prism3d/shared/cad/result";
import { ModelReader, OpenModel } from "../open-model";
import { readModel } from "../read-model";
import { type FromWorker, type ToWorker, WorkerSide } from "../worker-side";

const bytes = (value: string) => new TextEncoder().encode(value);
// Unlike happy-dom's Blob, the runtime's Blob survives a real worker structured clone.
const stl = new NativeBlob([
  `solid support
  facet normal 0 0 1
    outer loop
      vertex 1 2 3
      vertex 4 2 3
      vertex 1 8 3
    endloop
  endfacet
endsolid support`,
]);

function cad(result: "ready" | "stale" | "absent") {
  const bodies = [
    { id: "s_base/1", name: "Base" },
    { id: "s_clip/1", name: "Clip" },
  ];
  const design = bytes(JSON.stringify({ format: "prism3d.design", version: 1, bodies }));
  const files = new Map<string, Uint8Array>([["design.json", design]]);
  if (result !== "absent") {
    const saved = writeResult({
      design: digestOf(result === "stale" ? bytes("previous") : design),
      bodies: bodies.map(({ id }, i) => ({
        id,
        mesh: {
          points: new Float32Array([i * 30, 0, 0, i * 30 + 1, 0, 0, i * 30, 1, 0, i * 30, 0, 1]),
          triangles: new Uint32Array([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]),
        },
      })),
    });
    files.set("result.json", bytes(saved.text));
    for (const [key, mesh] of saved.meshes) files.set(key, mesh);
  }
  return writeArchive(files);
}

test("the module worker opens a device STL without sending its vertices back to the page", async () => {
  const session = new OpenModel("clip.STL", stl);
  try {
    expect(session.shown.status).toBe("opening");
    const shown = await session.opened;
    expect(shown).toEqual({
      status: "ready",
      format: "stl",
      plates: [{ number: 1, name: null, items: 1, outside: 0 }],
      warnings: 0,
    });
    if (!shown) throw new Error("Session closed while opening");
    expect(session.shown).toBe(shown);
    expect(await session.items(1, 0)).toEqual([{ index: 0, name: "clip.STL", printable: true }]);
  } finally {
    session.close();
  }
});

test("CAD names and relative positions come from current placed bodies, not rebuilt design steps", async () => {
  const result = await readModel("case.cad", await cad("ready"));
  if (result.status !== "ready" || result.model.format !== "cad") throw new Error(result.status);
  expect(result.model.bodies.map((b) => [b.id, b.name, b.mesh.points[0]])).toEqual([
    ["s_base/1", "Base", 0],
    ["s_clip/1", "Clip", 30],
  ]);
});

test("the worker can answer a later page of the object list without including any meshes", async () => {
  const session = new OpenModel("case.cad", new NativeBlob([await (await cad("ready")).arrayBuffer()]));
  try {
    expect(await session.opened).toMatchObject({ status: "ready", format: "cad", plates: [{ items: 2 }] });
    expect(await session.items(1, 1)).toEqual([{ index: 1, name: "Clip", printable: true }]);
    expect(await session.items(2, 0)).toEqual([]);
    expect(await session.warnings(0)).toEqual([]);
  } finally {
    session.close();
  }
});

test.each([
  ["absent", "no-result"],
  ["stale", "out-of-date"],
] as const)("a CAD file with a %s result cannot be opened in the slicer", async (status, expected) => {
  expect(await readModel("case.cad", await cad(status))).toEqual({ status: expected });
});

test("a damaged file and an unrecognised format are distinct from a worker fault", async () => {
  expect(await readModel("case.stl", new Blob(["not an STL"]))).toEqual({ status: "damaged" });
  expect(await readModel("case.stl.txt", stl)).toEqual({ status: "unsupported" });
  expect(await readModel("case.3mf", stl)).toMatchObject({ status: "damaged" });
});

test("oversized STL is refused before allocating a file buffer", async () => {
  class Oversized extends Blob {
    override get size() {
      return 256 * 1024 * 1024 + 1;
    }
    override arrayBuffer(): Promise<ArrayBuffer> {
      throw new Error("Oversized file was read");
    }
  }
  expect(await readModel("case.stl", new Oversized())).toMatchObject({ status: "too-large", limit: "file", at: "" });
});

class ManualWorker extends EventTarget {
  ended = false;
  readonly messages: ToWorker[] = [];

  postMessage(message: ToWorker) {
    this.messages.push(message);
  }
  terminate() {
    this.ended = true;
  }
  send(data: FromWorker) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

const ready = { type: "opened", result: { status: "ready", format: "stl", warnings: 0, plates: [] } } as const;

test("replacement ends the old read before starting the next, and late messages are ignored", async () => {
  const first = new ManualWorker();
  const second = new ManualWorker();
  const readers = new ModelReader();
  const a = readers.open("first.stl", stl, () => first);
  let notified = 0;
  a.subscribe(() => notified++);
  let stoppedBeforeStart = false;
  const b = readers.open("other.stl", stl, () => {
    stoppedBeforeStart = first.ended;
    return second;
  });
  expect(stoppedBeforeStart).toBe(true);
  first.send(ready);
  first.dispatchEvent(new Event("error"));
  expect(await a.opened).toBeUndefined();
  expect(a.shown.status).toBe("opening");
  expect(notified).toBe(0);
  expect(b.shown.status).toBe("opening");
  second.send(ready);
  expect(await b.opened).toEqual(ready.result);
  readers.leave();
  expect(second.ended).toBe(false);
  b.close();
  expect(second.ended).toBe(true);
});

test.each(["cancel", "leave"] as const)("%s during opening immediately releases the worker", async (action) => {
  const worker = new ManualWorker();
  const readers = new ModelReader();
  const session = readers.open("part.stl", stl, () => worker);
  readers[action]();
  expect(worker.ended).toBe(true);
  expect(await session.opened).toBeUndefined();
  expect(await session.items(1, 0)).toBeUndefined();
});

test.each(["error", "messageerror", "memory"] as const)("a worker %s permits opening another file", async (failure) => {
  const worker = new ManualWorker();
  const readers = new ModelReader();
  const session = readers.open("bad.stl", stl, () => worker);
  const states: string[] = [];
  session.subscribe(() => states.push(session.state));
  if (failure === "memory") worker.send({ type: "opened", result: { status: "memory" } });
  else worker.dispatchEvent(new Event(failure));
  expect(await session.opened).toEqual({ status: failure === "memory" ? "memory" : "failed" });
  expect(states).toEqual(["stopped"]);
  expect(worker.ended).toBe(true);
  const next = readers.open("good.stl", stl);
  try {
    expect((await next.opened)?.status).toBe("ready");
  } finally {
    next.close();
  }
});

test("closing or crashing after opening settles all outstanding page requests", async () => {
  for (const close of [false, true]) {
    const worker = new ManualWorker();
    const session = new OpenModel("first.stl", stl, () => worker);
    let told = 0;
    session.subscribe(() => told++)();
    worker.send(ready);
    const pending = Promise.all([session.items(1, 0), session.warnings(0)]);
    if (close) session.close();
    else worker.dispatchEvent(new Event("error"));
    worker.send({ type: "items", id: 1, rows: [] });
    expect(await pending).toEqual([undefined, undefined]);
    expect(told).toBe(0);
    expect(worker.ended).toBe(true);
    expect(session.shown.status).toBe(close ? "ready" : "failed");
  }
});

test("a worker that cannot start settles the read with a fault", async () => {
  const session = new OpenModel("test.stl", stl, () => {
    throw new Error("unavailable");
  });
  expect(await session.opened).toEqual({ status: "failed" });
});

test("a failed message releases the session and settles requests even after a successful read", async () => {
  class Broken extends ManualWorker {
    override postMessage(message: ToWorker) {
      if (message.type !== "open") throw new RangeError("out of memory");
    }
  }
  const worker = new Broken();
  const session = new OpenModel("test.stl", stl, () => worker);
  worker.send(ready);
  expect(await session.items(1, 0)).toBeUndefined();
  expect(worker.ended).toBe(true);
  expect(session.shown.status).toBe("memory");
});

test("one CAD body per list item, without copying mesh arrays into an answer", async () => {
  const messages: FromWorker[] = [];
  const side = new WorkerSide((message) => messages.push(message));
  await side.receive({ type: "open", name: "part.cad", file: await cad("ready") });
  await side.receive({ type: "items", plate: 1, id: 7, offset: 0 });
  expect(messages.at(-1)).toEqual({
    type: "items",
    id: 7,
    rows: [
      { index: 0, name: "Base", printable: true },
      { index: 1, name: "Clip", printable: true },
    ],
  });
});

test("a valid STL keeps usable geometry and lists the skipped facets and unsupported attributes", async () => {
  const binary = new Uint8Array(84 + 100);
  const view = new DataView(binary.buffer);
  view.setUint32(80, 2, true);
  view.setFloat32(84 + 24, 1, true);
  view.setFloat32(84 + 40, 1, true);
  view.setUint16(84 + 48, 9, true);
  const messages: FromWorker[] = [];
  const side = new WorkerSide((message) => messages.push(message));
  await side.receive({ type: "open", name: "mesh.stl", file: new Blob([binary]) });
  await side.receive({ type: "items", plate: 1, id: 5, offset: 0 });
  await side.receive({ type: "warnings", id: 6, offset: 0 });
  expect(messages[0]).toMatchObject({ result: { status: "ready", format: "stl", warnings: 2 } });
  expect(messages[1]).toEqual({ type: "items", id: 5, rows: [{ index: 0, name: "mesh.stl", printable: true }] });
  expect(messages[2]).toEqual({
    type: "warnings",
    id: 6,
    rows: [{ kind: "stl-attributes" }, { kind: "collapsed", count: 1 }],
  });
});
