import { expect, spyOn, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { fileURLToPath } from "node:url";
import { startKernel } from "@prism3d/shared/cad/kernel";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { OcctError, OcctErrorCode, OcctKernel, type XCAFDocument } from "occt-wasm";
import { ModelReader, OpenModel } from "../open-model";
import { readStep } from "../step";
import { type ToWorker, WorkerSide } from "../worker-side";

const wasm = await Bun.file(fileURLToPath(import.meta.resolve("occt-wasm/dist/occt-wasm.wasm"))).arrayBuffer();
const start = () => startKernel(wasm);

// Generate the exchange file, then load it in a fresh kernel, just as for a file from another program.
async function exported(fill: (kernel: OcctKernel, doc: XCAFDocument) => void, unit: "mm" | "inch" = "mm") {
  using kernel = await start();
  using doc = kernel.createXCAFDocument();
  fill(kernel, doc);
  return new Blob([doc.exportSTEP({ unit })]);
}

async function ready(file: Blob) {
  const read = await readStep(file, start);
  if (read.status !== "ready") throw new Error(JSON.stringify(read));
  return read.model;
}

function bounds(points: Float32Array) {
  const x = points.filter((_, at) => at % 3 === 0);
  const y = points.filter((_, at) => at % 3 === 1);
  const z = points.filter((_, at) => at % 3 === 2);
  return [Math.min(...x), Math.min(...y), Math.min(...z), Math.max(...x), Math.max(...y), Math.max(...z)];
}

test("an assembled case and lid arrive as named solids, with the lid still on top", async () => {
  const file = await exported((kernel, doc) => {
    const root = doc.addShape(kernel.makeBox(30, 20, 12), { name: "Case" });
    doc.addChild(root, kernel.makeBox(30, 20, 2), { name: "Lid", location: { tz: 12 } });
  });
  const model = await ready(file);
  expect(model.group).toBe("file");
  expect(model.bodies.map((body) => [body.name, bounds(body.mesh.points)])).toEqual([
    ["Case", [0, 0, 0, 30, 20, 12]],
    ["Lid", [0, 0, 12, 30, 20, 14]],
  ]);
  expect(model.warnings).toEqual([]);
});

test("a STEP exported in inches is tessellated in millimetres", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(25.4, 50.8, 76.2), { name: "REFERENCE; Inches" });
  }, "inch");
  const model = await ready(file);
  const [body] = model.bodies;
  if (!body) throw new Error("Missing box");
  expect(body.name).toBe("REFERENCE; Inches");
  const [, , , x, y, z] = bounds(body.mesh.points);
  expect(x).toBeCloseTo(25.4, 4);
  expect(y).toBeCloseTo(50.8, 4);
  expect(z).toBeCloseTo(76.2, 4);
});

test("two occurrences of one component both keep their assembly placements", async () => {
  const file = await exported((kernel, doc) => {
    const root = doc.addShape(kernel.makeBox(10, 5, 2), { name: "Plate" });
    const stud = doc.addShape(kernel.makeBox(1, 1, 1), { name: "Stud" });
    doc.addReference(root, stud, { matrix: [1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 2] });
    doc.addReference(root, stud, { matrix: [1, 0, 0, 8, 0, 1, 0, 1, 0, 0, 1, 2] });
  });
  const model = await ready(file);
  expect(model.bodies.map((body) => bounds(body.mesh.points))).toEqual([
    [0, 0, 0, 10, 5, 2],
    [1, 1, 2, 2, 2, 3],
    [8, 1, 2, 9, 2, 3],
  ]);
  expect(model.bodies.map((body) => body.name)).toEqual(["Plate", "Stud", "Stud"]);
});

function surface(kernel: OcctKernel, doc: XCAFDocument) {
  const [face] = kernel.getSubShapes(kernel.makeBox(4, 4, 1), "face");
  if (!face) throw new Error("No face");
  doc.addShape(face, { name: "Guide" });
}

test("a loose surface doesn't erase a useful solid or appear as a printable part", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(3, 4, 5), { name: "Box" });
    surface(kernel, doc);
  });
  const model = await ready(file);
  expect(model.bodies.map((body) => body.name)).toEqual(["Box"]);
  expect(model.warnings).toEqual([{ kind: "step", geometry: "surface", name: "Guide", count: 1 }]);
});

test("a surface without a solid is different from a damaged exchange file", async () => {
  expect(await readStep(await exported(surface), start)).toEqual({ status: "no-solids" });
  expect(await readStep(new Blob(["empty"]), start)).toEqual({ status: "damaged" });
  expect(await readStep(new Blob(["ISO-10303-21;\nINVALID;\nEND-ISO-10303-21;"]), start)).toEqual({
    status: "damaged",
  });
});

test("a missing triangle in one body refuses the whole assembly by name", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(6, 8, 10), { name: "Base" });
    doc.addShape(kernel.makeBox(6, 8, 1), { name: "Cover" });
  });
  const kernel = await start();
  const mesh = kernel.meshShape.bind(kernel);
  let count = 0;
  spyOn(kernel, "meshShape").mockImplementation((solid, options) => {
    const result = mesh(solid, options);
    if (++count === 2) result.indices = result.indices.slice(3);
    return result;
  });
  expect(await readStep(file, async () => kernel)).toEqual({ status: "invalid-solid", name: "Cover", number: 2 });
});

test("missing or invalid triangulation refuses the affected solid; lack of memory is capacity", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(10, 5, 1), { name: "Top" });
  });
  for (const code of [OcctErrorCode.TessellationFailed, OcctErrorCode.OutOfMemory]) {
    const kernel = await start();
    spyOn(kernel, "meshShape").mockImplementation(() => {
      throw new OcctError("meshShape", "test", code);
    });
    const result = await readStep(file, async () => kernel);
    if (code === OcctErrorCode.OutOfMemory) expect(result).toEqual({ status: "capacity" });
    else expect(result).toEqual({ status: "invalid-solid", name: "Top", number: 1 });
  }
});

test("curved surfaces with seams remain closed after meshing", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeCylinder(2, 10), { name: "Pin" });
    doc.addShape(kernel.makeSphere(4), { name: "Ball" });
  });
  const model = await ready(file);
  expect(model.bodies.map((body) => body.name)).toEqual(["Pin", "Ball"]);
  expect(model.warnings).toEqual([]);
});

test("a loose curve is listed by name without counting edges of solid faces", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(10, 5, 2), { name: "Mount" });
    doc.addShape(kernel.makeLineEdge({ x: 20, y: 0, z: 0 }, { x: 20, y: 10, z: 0 }), { name: "Axis" });
  });
  const model = await ready(file);
  expect(model.warnings).toEqual([{ kind: "step", geometry: "curve", count: 1, name: "Axis" }]);
});

test("nested assemblies compose rotation and translation in the file's order", async () => {
  const file = await exported((kernel, doc) => {
    const root = doc.addShape(kernel.makeBox(60, 30, 3), { name: "Plate" });
    const bracket = doc.addShape(kernel.makeBox(10, 5, 1), { name: "Bracket" });
    doc.addChild(bracket, kernel.makeBox(1, 2, 3), { name: "Pin", location: { tx: 8, tz: 1 } });
    doc.addReference(root, bracket, { matrix: [0, -1, 0, 50, 1, 0, 0, 5, 0, 0, 1, 3] });
  });
  const model = await ready(file);
  expect(model.bodies.map((body) => bounds(body.mesh.points))).toEqual([
    [0, 0, 0, 60, 30, 3],
    [45, 5, 3, 50, 15, 4],
    [48, 13, 4, 50, 14, 7],
  ]);
});

test.each([".STP", ".step"])(
  "a %s import uses the model worker and publishes one plate of named parts",
  async (ext) => {
    const file = await exported((kernel, doc) => {
      doc.addShape(kernel.makeBox(20, 12, 6), { name: "Tray" });
      doc.addShape(kernel.makeBox(20, 12, 1), { name: "Lid" });
      surface(kernel, doc);
    });
    const session = new OpenModel(`kit${ext}`, new NativeBlob([await file.arrayBuffer()]));
    try {
      expect(await session.opened).toEqual({
        status: "ready",
        format: "step",
        plates: [{ number: 1, name: null, items: 2, outside: 0 }],
        warnings: 1,
      });
      expect(await session.items(1, 0)).toEqual([
        { index: 0, name: "Tray", printable: true },
        { index: 1, name: "Lid", printable: true },
      ]);
      expect(await session.warnings(0)).toEqual([{ kind: "step", geometry: "surface", count: 1, name: "Guide" }]);
    } finally {
      session.close();
    }
  },
  15_000,
);

test("capacity limits count all placed solids and triangles together", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(2, 2, 2));
    doc.addShape(kernel.makeBox(4, 4, 4));
  });
  for (const limits of [{ solids: 1 }, { triangles: 23 }, { faces: 11 }, { points: 47 }, { occurrences: 1 }]) {
    expect(await readStep(file, start, limits)).toEqual({ status: "capacity" });
  }
});

test("a kernel startup fault is not misreported as a damaged source file", async () => {
  const file = await exported(surface);
  const failure = new Error("asset offline");
  await expect(
    readStep(file, async () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
});

test("refuse excessive, unreadable or external STEP input before loading the kernel", async () => {
  class Missing extends Blob {
    override text(): Promise<string> {
      return Promise.reject(new DOMException("Drive removed", "NotReadableError"));
    }
  }
  const noKernel = async (): Promise<never> => {
    throw new Error("Kernel must not load");
  };
  const file = new Blob(["ISO-10303-21;\nREFERENCE;\nENDSEC;\nEND-ISO-10303-21;"]);
  expect(await readStep(file, noKernel)).toEqual({ status: "unsafe" });
  expect(await readStep(file, noKernel, { bytes: 10 })).toEqual({ status: "capacity" });
  expect(await readStep(new Missing(), noKernel)).toEqual({ status: "unreadable" });
});

test("replacing a STEP file during kernel startup cannot publish the old model", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(2, 3, 4), { name: "Old" });
  });
  const loading = Promise.withResolvers<void>();
  const continueLoad = Promise.withResolvers<OcctKernel>();
  const kernel = await start();
  const init = spyOn(OcctKernel, "init").mockImplementation(() => {
    loading.resolve();
    return continueLoad.promise;
  });
  const reader = new ModelReader(new BrowserRuntime({ installed: [] }).openWork);
  class DelayedWorker extends EventTarget {
    readonly side = new WorkerSide((data) => this.dispatchEvent(new MessageEvent("message", { data })));
    finished: Promise<void> | undefined;
    stopped = false;
    terminate() {
      this.stopped = true;
    }
    postMessage(message: ToWorker) {
      this.finished = this.side.receive(message);
    }
  }
  const worker = new DelayedWorker();
  try {
    const old = reader.open("old.step", file, () => worker);
    await loading.promise;
    const next = reader.open("new.step", new NativeBlob(["damaged"]));
    expect(worker.stopped).toBe(true);
    expect(await old.opened).toBeUndefined();
    continueLoad.resolve(kernel);
    await worker.finished;
    expect(old.shown.status).toBe("closed");
    expect(await next.opened).toEqual({ status: "damaged" });
    expect(reader.current).toBe(next);
  } finally {
    init.mockRestore();
    reader.cancel();
  }
});
