import { describe, expect, spyOn, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { fileURLToPath } from "node:url";
import { startKernel } from "@prism3d/shared/cad/kernel";
import type { Mesh } from "@prism3d/shared/cad/result";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { OcctError, OcctErrorCode, OcctKernel, type XCAFDocument } from "occt-wasm";
import { readPlates } from "../../import/plates";
import { closed } from "../closed";
import { EditorDocument } from "../editor-document";
import { ModelReader } from "../model-reader";
import { summary } from "../model-summary";
import { OpenModel } from "../open-model";
import { PartSource } from "../source-parts";
import { readStep } from "../step";
import { stepNotices } from "../step-notices";
import { type ToWorker, WorkerSide } from "../worker-side";
import { writeEditable } from "../write-editable";

const wasm = await Bun.file(fileURLToPath(import.meta.resolve("occt-wasm/dist/occt-wasm.wasm"))).arrayBuffer();
const start = () => startKernel(wasm);

// Round-trips let us construct specific edge cases; the CADProps fixtures below exercise independent exports.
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

function stepFixture(name: string) {
  return Bun.file(new URL(`./fixtures/step/${name}.step`, import.meta.url));
}

describe("public CADProps STEP fixtures", () => {
  test("one closed inch solid opens at its physical size in millimetres", async () => {
    const model = await ready(stepFixture("inch-block"));
    expect(model.bodies).toHaveLength(1);
    expect(model.warnings).toEqual([]);
    const [body] = model.bodies;
    if (!body) throw new Error("Missing block");
    const actual = bounds(body.mesh.points);
    for (const [axis, expected] of [0, 0, 0, 25.4, 50.8, 76.2].entries()) {
      expect(actual[axis]).toBeCloseTo(expected, 4);
    }
  });

  test("two occurrences keep their separate placements in one file group", async () => {
    const model = await ready(stepFixture("assembly"));
    expect(model.group).toBe("file");
    expect(model.bodies).toHaveLength(2);
    expect(model.bodies.map((body) => bounds(body.mesh.points))).toEqual(
      expect.arrayContaining([
        [0, 0, 0, 10, 20, 30],
        [40, 0, 0, 50, 20, 30],
      ]),
    );
  });

  test("a valid face-only file is refused as having no solids", async () => {
    expect(await readStep(stepFixture("open-surface"), start)).toEqual({ status: "no-solids" });
  });
});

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

test("a partial face with a large hole names the affected part even when all face IDs were drawn", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(6, 8, 10), { name: "Base" });
    doc.addShape(kernel.makeBox(6, 8, 1), { name: "Cover" });
  });
  const kernel = await start();
  const mesh = kernel.meshShape.bind(kernel);
  let count = 0;
  spyOn(kernel, "meshShape").mockImplementation((solid, options) => {
    const result = mesh(solid, options);
    if (++count >= 2) result.indices = result.indices.slice(3);
    return result;
  });
  const result = await readStep(file, async () => kernel);
  if (result.status !== "ready") throw new Error(result.status);
  expect(result.model.bodies.map((b) => b.name)).toEqual(["Base", "Cover"]);
  expect(result.model.warnings).toEqual([{ kind: "step-shape", name: "Cover", number: 2 }]);
});

test("a four-use edge balances when two triangles meet it in each direction", () => {
  // Two outlined tetrahedra touch only along edge 0–1.
  const points = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, -1, 0, 0, 0, -1]);
  const triangles = new Uint32Array([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3, 0, 4, 1, 0, 1, 5, 0, 5, 4, 1, 4, 5]);
  expect(closed({ points, triangles })).toBe(true);
  expect(closed({ points, triangles: triangles.slice(3) })).toBe(false);
});

test.each(["inside out", "mirrored"])("an %s solid has outward triangle winding", async (mode) => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(2, 3, 4), { name: "Box" });
  });
  const kernel = await start();
  if (mode === "inside out") {
    const draw = kernel.meshShape.bind(kernel);
    spyOn(kernel, "meshShape").mockImplementation((solid, options) => {
      const result = draw(solid, options);
      result.indices.reverse();
      return result;
    });
    spyOn(kernel, "getVolume").mockReturnValue(-24);
  } else {
    const place = kernel.transform.bind(kernel);
    spyOn(kernel, "transform").mockImplementation((solid) => place(solid, [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]));
  }
  const result = await readStep(file, async () => kernel);
  if (result.status !== "ready") throw new Error(result.status);
  expect(result.model.warnings).toEqual([]);
  const mesh = result.model.bodies[0]?.mesh;
  if (!mesh) throw new Error("missing body");
  expect(bounds(mesh.points)).toEqual(mode === "mirrored" ? [-2, 0, 0, 0, 3, 4] : [0, 0, 0, 2, 3, 4]);
  expect(signedTopArea(mesh)).toBe(6);
});

// The top face must wind counterclockwise as seen from above.
function signedTopArea(mesh: Mesh) {
  let topArea = 0;
  for (let i = 0; i < mesh.triangles.length; i += 3) {
    const [a, b, c] = Array.from(mesh.triangles.slice(i, i + 3), (v) => mesh.points.slice(v * 3, v * 3 + 3));
    if (a?.[2] !== 4 || b?.[2] !== 4 || c?.[2] !== 4) continue;
    const [ax = NaN, ay = NaN] = a;
    const [bx = NaN, by = NaN] = b;
    const [cx = NaN, cy = NaN] = c;
    topArea += ((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) / 2;
  }
  return topArea;
}

test.each([0.951, 0.949])(
  "a translated part with gaps is assessed around its own centre at scale %s",
  async (scale) => {
    const file = await exported((kernel, doc) => {
      doc.addShape(kernel.makeBoxFromCorners({ x: 1000, y: 20, z: 10 }, { x: 1012, y: 24, z: 14 }), { name: "Screw" });
    });
    const kernel = await start();
    const draw = kernel.meshShape.bind(kernel);
    spyOn(kernel, "meshShape").mockImplementation((solid, options) => {
      const result = draw(solid, options);
      // Removing one of twelve equal-area triangles leaves 11/12 of the original volume about the centre.
      result.indices = result.indices.slice(3);
      for (let i = 0; i < result.positions.length; i += 3)
        result.positions[i] = 1000 + (((result.positions[i] ?? NaN) - 1000) * scale * 12) / 11;
      return result;
    });
    const result = await readStep(file, async () => kernel);
    if (result.status !== "ready") throw new Error(result.status);
    expect(result.model.warnings).toEqual([
      { kind: scale === 0.951 ? "step-gaps" : "step-shape", name: "Screw", number: 1 },
    ]);
  },
);

test("a closed mesh missing substantial volume is reported even though all edges balance", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(1, 2, 3), { name: "Terminal" });
  });
  const kernel = await start();
  spyOn(kernel, "getVolume").mockReturnValue(9);
  const result = await readStep(file, async () => kernel);
  if (result.status !== "ready") throw new Error(result.status);
  expect(result.model.warnings).toEqual([{ kind: "step-shape", name: "Terminal", number: 1 }]);
});

test("a terminal with only part of its cone side drawn warns even with every face ID present", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeCone(1, 0.8, 1), { name: "Terminal" });
  });
  const kernel = await start();
  const draw = kernel.meshShape.bind(kernel);
  spyOn(kernel, "meshShape").mockImplementation((solid, options) => {
    const mesh = draw(solid, options);
    const groups = mesh.faceGroups;
    if (groups?.length !== 9) throw new Error("Expected the side and both caps");
    // The side of the frustum spans both Z heights. Keep one third of that group.
    for (let i = 0; i < groups.length; i += 3) {
      const start = groups[i] ?? 0;
      const count = groups[i + 1] ?? 0;
      const heights = mesh.indices.slice(start, start + count).map((v) => mesh.positions[v * 3 + 2] ?? 0);
      if (new Set(heights).size < 2) continue;
      const removed = 3 * Math.floor((count * 2) / 9);
      mesh.indices = new Uint32Array([...mesh.indices.slice(0, start), ...mesh.indices.slice(start + removed)]);
      groups[i + 1] = count - removed;
      break;
    }
    return mesh;
  });
  const result = await readStep(file, async () => kernel);
  if (result.status !== "ready") throw new Error(result.status);
  expect(result.model.warnings).toEqual([{ kind: "step-shape", name: "Terminal", number: 1 }]);
});

test("a retry cannot replace a fine mesh with another incomplete mesh or a mesh missing a face", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(10, 5, 2), { name: "Clip" });
  });
  const kernel = await start();
  const draw = kernel.meshShape.bind(kernel);
  spyOn(kernel, "meshShape").mockImplementation((solid, options) => {
    const mesh = draw(solid, options);
    if (options?.linearDeflection === 0.1) {
      // Repeating one face ID does not make up for the missing face.
      mesh.faceGroupsIndexed?.fill(0);
    } else {
      mesh.faceGroupsIndexed = mesh.faceGroupsIndexed?.slice(1);
    }
    return mesh;
  });
  const result = await readStep(file, async () => kernel);
  if (result.status !== "ready") throw new Error(result.status);
  expect(result.model.warnings).toEqual([{ kind: "step-gaps", name: "Clip", number: 1 }]);
});

test("missing CAD volume information does not discard a drawable part or approve a coarse retry", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(1, 2, 3), { name: "Bracket" });
  });
  const kernel = await start();
  spyOn(kernel, "getVolume").mockImplementation(() => {
    throw new OcctError("getVolume", "test", OcctErrorCode.KernelError);
  });
  const result = await readStep(file, async () => kernel);
  if (result.status !== "ready") throw new Error(result.status);
  expect(result.model.bodies).toHaveLength(1);
});

test.each([0.05, 0.1, null])("only a fresh, complete retry within one percent is accepted at %s", async (success) => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(10, 5, 2), { name: "DIN clip" });
  });
  const kernel = await start();
  const draw = kernel.meshShape.bind(kernel);
  const attempts: number[] = [];
  const fresh: boolean[] = [];
  spyOn(kernel, "meshShape").mockImplementation((solid, options) => {
    fresh.push(!kernel.hasTriangulation(solid));
    const tolerance = options?.linearDeflection ?? 0;
    attempts.push(tolerance);
    const m = draw(solid, options);
    if (tolerance === 0.02) m.faceGroupsIndexed = m.faceGroupsIndexed?.slice(1);
    else if (tolerance !== success)
      for (let i = 0; i < m.positions.length; i += 3) m.positions[i] = (m.positions[i] ?? NaN) * 0.98;
    return m;
  });
  const result = await readStep(file, async () => kernel);
  if (result.status !== "ready") throw new Error(result.status);
  expect(attempts).toEqual(success === 0.05 ? [0.02, 0.05] : [0.02, 0.05, 0.1]);
  expect(fresh.every(Boolean)).toBe(true);
  const [clip] = result.model.bodies;
  if (!clip) throw new Error("Missing clip");
  expect(bounds(clip.mesh.points)).toEqual([0, 0, 0, 10, 5, 2]);
  expect(result.model.warnings).toEqual(success ? [] : [{ kind: "step-gaps", name: "DIN clip", number: 1 }]);
});

test("a validity flag alone does not prevent opening a usable solid", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(3, 3, 3), { name: "Button" });
  });
  const kernel = await start();
  spyOn(kernel, "isValid").mockReturnValue(false);
  expect((await readStep(file, async () => kernel)).status).toBe("ready");
});

test("comments, spaces before the header semicolon and trailing padding are tolerated", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(1, 2, 3), { name: "Cap" });
  });
  const source = (await file.text()).replace("ISO-10303-21;", "/* notice */\nISO-10303-21 ;");
  const model = await ready(new Blob([source, "\0\0\0"]));
  expect(model.bodies[0]?.name).toBe("Cap");
});

test("Windows-1252 and UTF-8 labels survive decoding without corrupting X2 names", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(1, 2, 3), { name: "Enclosure" });
  });
  const text = await file.text();
  for (const raw of ["Gehäuse", "Geh\\X2\\00E4\\X0\\use", "Geh\u00e4use-latin"]) {
    const source = text.replaceAll("Enclosure", raw);
    const file = raw.endsWith("-latin")
      ? new Blob([Uint8Array.from(source.replaceAll("-latin", ""), (c) => c.charCodeAt(0))])
      : new Blob([source]);
    const model = await ready(file);
    expect(model.bodies[0]?.name).toBe("Gehäuse");
  }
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
      for (const x of [30, 40]) {
        doc.addShape(kernel.makeLineEdge({ x, y: 0, z: 0 }, { x, y: 1, z: 0 }), { name: `Axis ${x}` });
      }
    });
    const session = new OpenModel(`kit${ext}`, new NativeBlob([await file.arrayBuffer()]));
    try {
      expect(await session.opened).toMatchObject({
        status: "ready",
        format: "step",
        plates: [{ number: 1, name: null, items: 2, outside: 0 }],
        warnings: 0,
        notes: 2,
      });
      expect(await session.items("plate1", 0)).toEqual([
        { index: 0, name: "Tray", printable: true, ref: { source: 0, plate: 1, index: 0 } },
        { index: 1, name: "Lid", printable: true, ref: { source: 0, plate: 1, index: 1 } },
      ]);
      expect(await session.warnings(0)).toEqual([
        { kind: "step", geometry: "surface", count: 1, name: "Guide" },
        { kind: "step-lines" },
      ]);
    } finally {
      session.close();
    }
  },
  15_000,
);

test("STEP conversion lists ignored surfaces and curves while preserving every placed solid", async () => {
  const file = await exported((kernel, doc) => {
    doc.addShape(kernel.makeBox(20, 12, 6), { name: "Tray" });
    doc.addShape(kernel.makeBox(20, 12, 1), { name: "Lid" });
    surface(kernel, doc);
    doc.addShape(kernel.makeLineEdge({ x: 30, y: 0, z: 0 }, { x: 30, y: 1, z: 0 }), { name: "Axis" });
  });
  const imported = await ready(file);
  const source = new PartSource(0, "kit.step", file, {
    ...imported,
    marked: new Set(),
    warnings: stepNotices(imported.warnings),
  });
  const editor = new EditorDocument(
    () => true,
    () => {},
  );
  const opened = summary(source.model);
  if (opened.status !== "ready") throw new Error(JSON.stringify(opened));
  editor.open(opened.plates, undefined);
  const draft = { document: editor.snapshot(), revisions: [] };
  const review = await writeEditable(source, () => source, draft);
  if (review.status !== "review" || !review.canSave) throw new Error(JSON.stringify(review));
  expect(review.losses.map(({ detail }) => detail)).toEqual([
    "STEP curves and points",
    "STEP open surfaces: Guide (1)",
    "Triangle meshes replace STEP solids; assembly structure and other exchange metadata are not saved",
  ]);
  const converted = await writeEditable(source, () => source, { ...draft, approved: review.losses });
  if (converted.status !== "converted") throw new Error(JSON.stringify(converted));
  const reopened = await readPlates(converted.file);
  if (reopened.status !== "ready") throw new Error(JSON.stringify(reopened));
  expect(reopened.source.items.map(({ name }) => name)).toEqual(["Tray", "Lid"]);
});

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
    override arrayBuffer(): Promise<ArrayBuffer> {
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
