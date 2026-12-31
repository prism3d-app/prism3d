import { expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { writeArchive } from "@prism3d/shared/archive";
import { digestOf, writeResult } from "@prism3d/shared/cad/result";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { readStl } from "@prism3d/shared/stl";
import { readPlates } from "../../import/plates";
import { ModelReader } from "../model-reader";
import { OpenModel } from "../open-model";
import { previewPlate, usablePreview } from "../preview";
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

test("converts both CAD bodies from the exact authorized revision without changing the source", async () => {
  const file = await cad("ready");
  const original = await file.arrayBuffer();
  const runtime = new BrowserRuntime({
    installed: [{ id: "projects", apiBase: "/api/projects/" }],
    // The in-memory response in the test DOM may produce a Blob that the module worker cannot clone.
    fetch: async () => Object.assign(new Response(), { blob: async () => new NativeBlob([original]) }),
  });
  const session = { epoch: 1, access: { role: "user", profile: "maker", version: 2, printer_ids: null } } as const;
  runtime.setSession(session);
  const revision = { projectId: "p1", fileId: "f2", revisionId: "r3" };
  const saved = { ...revision, projectTitle: "Fixture", revision: 3, fileName: "Fixture.cad" };
  const model = new OpenModel("Fixture.cad", { runtime, session, saved });
  try {
    expect(await model.opened).toMatchObject({ status: "ready" });
    const selection = { distributionId: "app-orca", key: "fixture", slots: 1 };
    expect(model.plans.select("plate1", selection)).toBe(true);
    expect(
      model.plans.configure("plate1", selection, {
        distributionId: "app-orca",
        machine: {},
        process: {},
        filaments: [{}],
        local: { i0: { walls: 3 }, "i0.p1.f0": { walls: 5 } },
      }),
    ).toBe(true);
    const review = await model.writeEditable();
    if (review.status !== "review" || !review.confirm) throw new Error(JSON.stringify(review));
    expect(review).not.toHaveProperty("file");
    const converted = await review.confirm();
    if (converted.status !== "converted") throw new Error(JSON.stringify(converted));
    expect(converted.losses).toEqual(review.losses);
    const reopened = await readPlates(converted.file);
    if (reopened.status !== "ready") throw new Error(JSON.stringify(reopened));
    expect(reopened.editable?.origins).toEqual([{ name: "Fixture.cad", revision }]);
    expect(reopened.source.items.map(({ name }) => name)).toEqual(["Base", "Clip"]);
    expect(reopened.source.items.map(({ parts }) => parts[0]?.mesh.points[0])).toEqual([0, 30]);
    expect(reopened.editable?.plates[0]?.plan?.settings.values().next().value?.local).toEqual([
      { ref: { source: 0, plate: 1, index: 0 }, values: { walls: 3 } },
      { ref: { source: 0, plate: 1, index: 1 }, values: { walls: 3 } },
      { ref: { source: 0, plate: 1, index: 1 }, volume: { part: 0, first: 0 }, values: { walls: 5 } },
    ]);
    expect(await file.arrayBuffer()).toEqual(original);
    runtime.setSession(null);
    expect(await review.confirm()).toEqual({ status: "stale" });
  } finally {
    model.close();
  }
});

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
      notes: 0,
    });
    if (!shown) throw new Error("Session closed while opening");
    expect(session.shown).toBe(shown);
    expect(await session.items("plate1", 0)).toEqual([
      { index: 0, name: "clip.STL", printable: true, ref: { source: 0, plate: 1, index: 0 } },
    ]);
    const preview = await session.preview("plate1");
    if (preview?.result.status !== "ready") throw new Error("Missing STL preview");
    expect(preview.result.bodies[0]?.geometry.points).toEqual(new Float32Array([1, 2, 3, 4, 2, 3, 1, 8, 3]));
    expect(await session.preview("plate2")).toBeUndefined();
  } finally {
    session.close();
  }
});

test("the model session prepares an ASCII STL through the module worker and returns only the checked binary mesh", async () => {
  // Happy DOM's Blob is not the browser-native Blob that the real worker sends through structured clone.
  const original = globalThis.Blob;
  Object.defineProperty(globalThis, "Blob", { value: NativeBlob });
  const session = new OpenModel("clip.STL", stl);
  try {
    expect(await session.preparePlate("plate1")).toBeUndefined();
    expect(await session.opened).toMatchObject({ status: "ready" });
    expect(await session.preparePlate("plate2")).toEqual({ status: "unavailable" });
    const plate = await session.preparePlate("plate1");
    if (plate?.status !== "ready") throw new Error("No prepared plate");
    expect(plate.encoding).toBe("stl");
    expect(plate.file.size).toBe(134);
    expect(readStl(new Uint8Array(await plate.file.arrayBuffer()), 1)).toMatchObject({
      status: "ready",
      points: new Float32Array([1, 2, 3, 4, 2, 3, 1, 8, 3]),
    });
  } finally {
    session.close();
    globalThis.Blob = original;
  }
});

test("CAD names and relative positions come from current placed bodies, not rebuilt design steps", async () => {
  const result = await readModel("case.cad", await cad("ready"));
  if (result.status !== "ready" || result.model.format !== "cad") throw new Error(result.status);
  expect(result.model.bodies.map((b) => [b.id, b.name, b.mesh.points[0]])).toEqual([
    ["s_base/1", "Base", 0],
    ["s_clip/1", "Clip", 30],
  ]);
  const preview = previewPlate(result.model, 1);
  if (preview.status !== "ready") throw new Error("Missing CAD bodies");
  expect(preview.area[1][0]).toBeCloseTo(35.65);
  expect(previewPlate(result.model, 2)).toEqual({ status: "unavailable" });
});

test("a model with extreme bounds or invalid preview data cannot position a view", async () => {
  const result = await readModel("clip.stl", stl);
  if (result.status !== "ready") throw new Error(result.status);
  const preview = previewPlate(result.model, 1);
  if (preview.status !== "ready") throw new Error("Missing preview");
  expect(usablePreview(preview)).toBe(preview);
  expect(
    usablePreview({
      ...preview,
      area: [
        [NaN, 0, 0],
        [1, 1, 1],
      ],
    }),
  ).toEqual({ status: "unavailable" });
  expect(usablePreview({ ...preview, bed: [] })).toEqual({ status: "unavailable" });
  const body = preview.bodies[0];
  if (!body) throw new Error("Missing body");
  expect(
    usablePreview({
      ...preview,
      bodies: [
        {
          ...body,
          transform: [
            [1, 0, 0],
            [0, 1, 0],
            [0, 0, 1],
            [Infinity, 0, 0],
          ],
        },
      ],
    }),
  ).toEqual({ status: "unavailable" });
});

test("the worker can answer a later page of the object list without including any meshes", async () => {
  const session = new OpenModel("case.cad", new NativeBlob([await (await cad("ready")).arrayBuffer()]));
  try {
    expect(await session.opened).toMatchObject({ status: "ready", format: "cad", plates: [{ items: 2 }] });
    expect(await session.preparePlate("plate1")).toEqual({ status: "unsupported" });
    expect(await session.items("plate1", 1)).toEqual([
      { index: 1, name: "Clip", printable: true, ref: { source: 0, plate: 1, index: 1 } },
    ]);
    expect(await session.items("plate2", 0)).toBeUndefined();
    expect(await session.warnings(0)).toEqual([]);
    const preview = await session.preview("plate1");
    if (preview?.result.status !== "ready") throw new Error("Missing CAD preview");
    expect(preview.result.bodies.map(({ id, geometry }) => [String(id), geometry.points[0]])).toEqual([
      ["cad:s_base/1", 0],
      ["cad:s_clip/1", 30],
    ]);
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

test.each(["gcode", "BGCODE"])("a loose %s toolpath is not a model to edit", async (extension) => {
  expect(await readModel(`part.${extension}`, new Blob())).toEqual({ status: "sliced" });
});

test("a device G-code file produces a toolpath but no editable plate or Library source", async () => {
  const file = new NativeBlob(["G90\nM83\nG0 X10 Y2 Z0.2\n; TYPE:Outer wall\nG1 X30 E1\n"]);
  const session = new OpenModel("Plate.GCODE", file);
  try {
    const result = await session.opened;
    if (result?.status !== "toolpath") throw new Error(`Expected toolpath, got ${result?.status}`);
    expect(session.library).toBeUndefined();
    expect(result.path.lines[0]?.points).toEqual(new Float32Array([10, 2, 0.2, 30, 2, 0.2]));
    expect(session.editableSnapshot()).toBeUndefined();
    expect(await session.preparePlate("plate1")).toBeUndefined();
    expect(await session.items("plate1", 0)).toBeUndefined();
  } finally {
    session.close();
  }
});

test.each(["stl", "3mf", "cad"])("a removed %s file is unreadable rather than damaged", async (extension) => {
  class Removed extends Blob {
    override slice() {
      return this;
    }
    override arrayBuffer(): Promise<ArrayBuffer> {
      return Promise.reject(new DOMException("File changed", "NotReadableError"));
    }
  }
  const result = await readModel(`part.${extension}`, new Removed([bytes("missing".repeat(40))]));
  expect(result.status).toBe("unreadable");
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

const ready = {
  type: "opened",
  result: {
    status: "ready",
    format: "stl",
    warnings: 0,
    notes: 0,
    plates: [{ number: 1, name: null, items: 1, outside: 0 }],
  },
} as const;

const work = () => new BrowserRuntime({ installed: [] }).openWork;

test("discard uses the same worker, drops staged sources, and rejects old requests and row handles", async () => {
  const owner = work();
  const other = {
    name: "CAD",
    address: "/workspace/cad",
    state: "open" as const,
    subscribe: () => () => {},
    close() {},
  };
  owner.hold(other);
  const worker = new ManualWorker();
  const model = new ModelReader(owner).open("Original.stl", stl, () => worker);
  try {
    worker.send(ready);
    const original = { index: 0, name: "Original.stl", printable: true, ref: { source: 0, plate: 1, index: 0 } };
    const listing = model.items("plate1", 0);
    worker.send({ type: "items", id: 1, rows: [original] });
    expect(await listing).toEqual([original]);

    const staging = model.parts.stage("plate1", new File(["part"], "Part.stl"), new AbortController().signal);
    await Promise.resolve();
    worker.send({
      type: "load-parts",
      id: 2,
      result: { status: "ready", parts: [{ source: 1, plate: 1, index: 0 }], warnings: [], notes: [] },
    });
    expect((await staging).accept?.()).toBe(true);
    const staleRows = model.items("plate1", 0);
    const discard = model.stageDiscard();
    expect(discard?.()).toBe(true);
    expect(discard?.()).toBe(false);
    expect(worker.messages.at(-1)).toEqual({ type: "discard-parts", id: 4, source: 1 });
    worker.send({ type: "items", id: 3, rows: [original] });
    expect(await staleRows).toBeUndefined();
    expect(model.parts.edit({ type: "remove-part", from: "plate1", part: original.ref })).toBe(false);
    expect(model.plates).toMatchObject([{ id: "plate1", items: 1, name: null }]);
    expect(model.shown).toBe(ready.result);
    expect(worker.messages.filter(({ type }) => type === "open")).toEqual([
      { type: "open", name: "Original.stl", file: stl },
    ]);
    expect(worker.ended).toBe(false);
    expect(owner.sessions).toEqual([other, model]);
  } finally {
    owner.end();
  }
});

test("a confirmation from a replaced model cannot act on the new one", () => {
  const owner = work();
  const reader = new ModelReader(owner);
  try {
    const first = new ManualWorker();
    const original = reader.open("Original.stl", stl, () => first);
    first.send(ready);
    original.command({ type: "insert-plate", index: 1 });
    const discard = original.stageDiscard();
    const second = new ManualWorker();
    const replacement = reader.open("Replacement.stl", stl, () => second);
    second.send(ready);
    replacement.command({ type: "insert-plate", index: 1 });
    expect(discard?.()).toBe(false);
    expect(replacement.plates).toHaveLength(2);
  } finally {
    owner.end();
  }
});

test.each([false, true])(
  "replacing a ready model closes the only held session, including after leaving: %s",
  (leave) => {
    const owner = work();
    const first = new ManualWorker();
    const reader = new ModelReader(owner);
    const a = reader.open("first.stl", stl, () => first);
    expect(reader.current).toBe(a);
    first.send(ready);
    if (leave) reader.leave();
    const page = leave ? new ModelReader(owner) : reader;
    expect(first.ended).toBe(false);
    const b = page.open("next.stl", stl, () => new ManualWorker());
    expect(page.current).toBe(b);
    expect(owner.sessions).toEqual([b]);
    expect(first.ended).toBe(true);
    expect(a.state).toBe("stopped");
    expect(a.shown.status).toBe("closed");
    owner.end();
    expect(b.shown.status).toBe("closed");
  },
);

test("leaving a reading page removes its pending session from the real runtime", async () => {
  const owner = work();
  const worker = new ManualWorker();
  const reader = new ModelReader(owner);
  const session = reader.open("read.stl", stl, () => worker);
  expect(owner.sessions).toEqual([session]);
  reader.leave();
  expect(owner.sessions).toEqual([]);
  expect(worker.ended).toBe(true);
  expect(session.shown.status).toBe("closed");
  expect(session.state).toBe("stopped");
  expect(await session.opened).toBeUndefined();
});

test("replacing the model leaves other apps alone, and sign-out stops the pending read", async () => {
  const owner = work();
  const reader = new ModelReader(owner);
  const design = {
    name: "CAD",
    address: "/workspace/cad",
    state: "open" as const,
    subscribe: () => () => {},
    close() {},
  };
  owner.hold(design);
  const worker = new ManualWorker();
  const session = reader.open("new.stl", stl, () => worker);
  expect(owner.sessions).toEqual([design, session]);
  owner.end();
  worker.send(ready);
  expect(worker.ended).toBe(true);
  expect(session.shown.status).toBe("closed");
  expect(session.state).toBe("stopped");
  expect(await session.opened).toBeUndefined();
  expect(reader.current).toBeUndefined();
});

test("replacement ends the old read before starting the next, and late messages are ignored", async () => {
  const first = new ManualWorker();
  const second = new ManualWorker();
  const readers = new ModelReader(work());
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
  expect(a.shown.status).toBe("closed");
  expect(notified).toBe(0);
  expect(b.shown.status).toBe("opening");
  second.send(ready);
  expect(await b.opened).toEqual(ready.result);
  readers.leave();
  expect(second.ended).toBe(false);
  readers.cancel();
  expect(second.ended).toBe(true);
});

test.each(["cancel", "leave"] as const)("%s during opening immediately releases the worker", async (action) => {
  const worker = new ManualWorker();
  const readers = new ModelReader(work());
  const session = readers.open("part.stl", stl, () => worker);
  readers[action]();
  expect(worker.ended).toBe(true);
  expect(await session.opened).toBeUndefined();
  expect(await session.items("plate1", 0)).toBeUndefined();
});

test.each(["error", "messageerror", "memory"] as const)("a worker %s permits opening another file", async (failure) => {
  const worker = new ManualWorker();
  const readers = new ModelReader(work());
  const session = readers.open("bad.stl", stl, () => worker);
  const states: string[] = [];
  session.subscribe(() => states.push(session.state));
  if (failure === "memory") worker.send({ type: "opened", result: { status: "capacity" } });
  else worker.dispatchEvent(new Event(failure));
  expect(await session.opened).toEqual({ status: failure === "memory" ? "capacity" : "failed" });
  expect(states).toEqual(["stopped"]);
  expect(worker.ended).toBe(true);
  const next = readers.open("good.stl", stl);
  try {
    expect((await next.opened)?.status).toBe("ready");
  } finally {
    readers.cancel();
  }
});

test("closing or crashing after opening settles all outstanding page requests", async () => {
  for (const close of [false, true]) {
    const worker = new ManualWorker();
    const session = new OpenModel("first.stl", stl, () => worker);
    let told = 0;
    session.subscribe(() => told++)();
    worker.send(ready);
    const pending = Promise.all([session.items("plate1", 0), session.warnings(0), session.preparePlate("plate1")]);
    if (close) session.close();
    else worker.dispatchEvent(new Event("error"));
    worker.send({ type: "items", id: 1, rows: [] });
    expect(await pending).toEqual([undefined, undefined, undefined]);
    expect(told).toBe(0);
    expect(worker.ended).toBe(true);
    expect(session.shown.status).toBe(close ? "closed" : "failed");
  }
});

test("a native preparation started before an edit cannot return after undo restores the original", async () => {
  const worker = new ManualWorker();
  const session = new OpenModel("part.stl", stl, () => worker);
  try {
    worker.send(ready);
    const preparing = session.preparePlate("plate1");
    expect(worker.messages.at(-1)).toEqual({ type: "prepare-plate", id: 1, plate: 1 });
    expect(session.plans.edit("plate1", { materials: [0], layerHeights: [{ z: 0, height: 0.1 }] })).toBe(true);
    expect(session.command({ type: "undo" })).toBe(true);
    expect(session.plans.changed("plate1")).toBe(false);
    const result = { status: "ready", encoding: "stl", file: new Blob(["prepared"]) } as const;
    worker.send({ type: "prepare-plate", id: 1, result });
    expect(await preparing).toEqual({ status: "unsupported" });
    const retry = session.preparePlate("plate1");
    worker.send({ type: "prepare-plate", id: 2, result });
    expect(await retry).toEqual(result);
  } finally {
    session.close();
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
  expect(await session.items("plate1", 0)).toBeUndefined();
  expect(worker.ended).toBe(true);
  expect(session.shown.status).toBe("capacity");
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
      { index: 0, name: "Base", printable: true, ref: { source: 0, plate: 1, index: 0 } },
      { index: 1, name: "Clip", printable: true, ref: { source: 0, plate: 1, index: 1 } },
    ],
  });
  await side.receive({ type: "prepare-plate", plate: 1, id: 8 });
  expect(messages.at(-1)).toEqual({ type: "prepare-plate", id: 8, result: { status: "unsupported" } });
});

test("a staged CAD file retains its distinct bodies and native placements on an empty plate", async () => {
  const messages: FromWorker[] = [];
  const side = new WorkerSide((message) => messages.push(message));
  await side.receive({ type: "open", name: "Main.stl", file: stl });
  await side.receive({ type: "load-parts", id: 1, source: 1, name: "Added.cad", file: await cad("ready") });
  const answer = messages.at(-1);
  if (answer?.type !== "load-parts" || answer.result.status !== "ready") throw new Error("CAD intake failed");
  const { parts } = answer.result;
  expect(parts).toEqual([
    { source: 1, plate: 1, index: 0 },
    { source: 1, plate: 1, index: 1 },
  ]);
  await side.receive({ type: "preview", id: 2, plate: null, membership: { excluded: [], added: parts } });
  const preview = messages.at(-1);
  if (preview?.type !== "preview" || preview.result.status !== "ready") throw new Error("Missing CAD projection");
  expect(preview.result.bodies.slice(0, 2).map(({ geometry }) => geometry.points[0])).toEqual([0, 30]);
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
  expect(messages[1]).toEqual({
    type: "items",
    id: 5,
    rows: [{ index: 0, name: "mesh.stl", printable: true, warning: true, ref: { source: 0, plate: 1, index: 0 } }],
  });
  expect(messages[2]).toEqual({
    type: "warnings",
    id: 6,
    rows: [{ kind: "stl-attributes" }, { kind: "collapsed", count: 1 }],
  });
});
