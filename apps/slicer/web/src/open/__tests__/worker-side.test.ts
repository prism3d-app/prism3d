import { expect, spyOn, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { writeArchive } from "@prism3d/shared/archive";
import { readThreeMf } from "@prism3d/shared/three-mf";
import { bodyId, type Geometry, type Transform, type Vector, type ViewBody } from "@prism3d/shared/viewport";
import { IDENTITY, place } from "../../../../../../shared/web/src/viewport/geometry";
import { referenceVolume } from "../../physical-target/reference-volume";
import { composePlacement } from "../../placement/affine";
import { estimateTurn, supportExposure } from "../../placement/auto-turn";
import { plateSpaceEdit, rotation } from "../../placement/transform-selection";
import { turnSurface } from "../../placement/turn-surface";
import { OpenModel } from "../open-model";
import type { PartMembership } from "../part-membership";
import { placedMeshBounds } from "../placed-mesh-bounds";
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

function dentedOctahedron(scale: number, dent: number): Geometry {
  const vertex = (x: number, y: number, z: number): Vector => [x * scale, y * scale, z * scale];
  const corners = [
    vertex(1, 0, 0),
    vertex(-1, 0, 0),
    vertex(0, 1, 0),
    vertex(0, -1, 0),
    vertex(0, 0, 1),
    vertex(0, 0, -1),
  ];
  const faces: readonly (readonly [number, number, number])[] = [
    [4, 0, 2],
    [4, 2, 1],
    [4, 1, 3],
    [4, 3, 0],
    [5, 2, 0],
    [5, 1, 2],
    [5, 3, 1],
    [5, 0, 3],
  ];
  const coordinates: number[] = [];
  const indices: number[] = [];
  const add = (a: Vector, b: Vector, c: Vector) => {
    const start = coordinates.length / 3;
    coordinates.push(...a, ...b, ...c);
    indices.push(start, start + 1, start + 2);
  };
  for (const [first, second, third] of faces) {
    const a = corners[first];
    const b = corners[second];
    const c = corners[third];
    if (!a || !b || !c) throw new Error("Missing octahedron corner");
    const centroid: Vector = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
    const inward: Vector = [centroid[0] * (1 - dent), centroid[1] * (1 - dent), centroid[2] * (1 - dent)];
    add(a, b, inward);
    add(b, c, inward);
    add(c, a, inward);
  }
  return { points: Float32Array.from(coordinates), triangles: Uint32Array.from(indices) };
}

function bake(mesh: Geometry, transform: Transform): Geometry {
  const baked = new Float32Array(mesh.points.length);
  for (let index = 0; index < mesh.points.length; index += 3) {
    const x = mesh.points[index];
    const y = mesh.points[index + 1];
    const z = mesh.points[index + 2];
    if (x === undefined || y === undefined || z === undefined) throw new Error("Missing vertex");
    baked.set(place([x, y, z], transform), index);
  }
  return mesh.triangles ? { points: baked, triangles: mesh.triangles } : { points: baked };
}

function exposure(mesh: Geometry, transform: Transform) {
  const surface = turnSurface([{ id: bodyId("part"), geometry: mesh, transform }]);
  if (!surface) throw new Error("Unverified surface");
  return supportExposure(surface, [0, 0, 1]);
}

function solidXml(mesh: Geometry) {
  const vertices: string[] = [];
  for (let index = 0; index < mesh.points.length; index += 3) {
    vertices.push(`<vertex x="${mesh.points[index]}" y="${mesh.points[index + 1]}" z="${mesh.points[index + 2]}"/>`);
  }
  const triangles = mesh.triangles;
  if (!triangles) throw new Error("Missing triangles");
  const faces: string[] = [];
  for (let index = 0; index < triangles.length; index += 3) {
    faces.push(`<triangle v1="${triangles[index]}" v2="${triangles[index + 1]}" v3="${triangles[index + 2]}"/>`);
  }
  return `<object id="7" name="Block"><mesh><vertices>${vertices.join("")}</vertices><triangles>${faces.join("")}</triangles></mesh></object>`;
}

test("the worker arranges a requested occurrence without changing the existing plate projection", async () => {
  const replies: FromWorker[] = [];
  const worker = new WorkerSide((reply) => replies.push(reply));
  await worker.receive({
    type: "open",
    name: "Block.3mf",
    file: await modelArchive(
      `<resources>${resource}</resources><build>
      <item objectid="7" transform="1 0 0 0 1 0 0 0 1 40 50 0"/>
      <item objectid="7" transform="1 0 0 0 1 0 0 0 1 0.5 1 0"/>
      </build>`,
      {},
    ),
  });
  await worker.receive({ type: "arrange", id: 1, plate: 1, keys: ["0:1:0"], volume: referenceVolume.volume });
  expect(replies.at(-1)).toEqual({
    type: "arrange",
    id: 1,
    result: {
      edits: [{ part: { source: 0, plate: 1, index: 0 }, deltaMm: [-36.5, -49] }],
      arranged: 1,
      unplaced: [],
    },
  });
  await worker.receive({ type: "preview", id: 2, plate: 1 });
  expect(replies.at(-1)).toMatchObject({
    type: "preview",
    result: {
      occurrences: [
        {
          bounds: [
            [40, 50, 0],
            [41, 51, 0],
          ],
        },
        {},
      ],
    },
  });
});

test("orient beats Reduce supports for a dented octahedron through the real worker", async () => {
  const mesh = bake(dentedOctahedron(30, 0.55), rotation([8, 0, 0]));
  const bounds = placedMeshBounds(mesh, IDENTITY);
  if (!bounds) throw new Error("Missing dented bounds");
  const bodies: ViewBody[] = [{ id: bodyId("part"), geometry: mesh, transform: IDENTITY }];
  const turned = estimateTurn(bodies, bounds);
  const bin = turned ? exposure(mesh, composePlacement(turned.correction, IDENTITY)) : exposure(mesh, IDENTITY);
  const replies: FromWorker[] = [];
  const worker = new WorkerSide((reply) => replies.push(reply));
  await worker.receive({
    type: "open",
    name: "Block.3mf",
    file: await modelArchive(`<resources>${solidXml(mesh)}</resources><build><item objectid="7"/></build>`, {}),
  });
  await worker.receive({ type: "orient", id: 1, plate: 1, keys: ["0:1:0"] });
  const reply = replies.at(-1);
  if (reply?.type !== "orient" || !reply.result?.edits[0])
    throw new Error(`Expected an orient correction, got ${JSON.stringify(reply)}`);
  const correction = reply.result.edits[0].correction;
  // Reduce supports stops at the axis and face bins. A sampled tilt is better, so routing orient to projectTurns fails here.
  expect(exposure(mesh, correction)).toBeLessThan(bin - 0.000001);
});

test("turn estimates classify nonprintable geometry without affecting the model worker", async () => {
  const replies: FromWorker[] = [];
  const worker = new WorkerSide((reply) => replies.push(reply));
  await worker.receive({ type: "open", name: "Block.3mf", file: await archive(1) });
  await worker.receive({ type: "turn", id: 1, plate: 1, keys: ["0:1:0"] });
  expect(replies.at(-1)).toEqual({ type: "turn", id: 1, result: { edits: [], unverified: 1, unchanged: 0 } });
  await worker.receive({ type: "turn", id: 2, plate: null, keys: ["0:1:0"] });
  expect(replies.at(-1)).toEqual({ type: "turn", id: 2, result: undefined });
  await worker.receive({ type: "orient", id: 3, plate: 1, keys: ["0:1:0"] });
  expect(replies.at(-1)).toEqual({ type: "orient", id: 3, result: { edits: [], unverified: 1, unchanged: 0 } });
});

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
        "; generated by PrusaSlicer 2.9.2\n\n; bed_shape = 0x0,120x0,120x160,0x160\n; layer_height = 0.15\n" +
        "; external_perimeter_extrusion_width = 100%\n; wiping_volumes_matrix = 0, 45, 120, 0\n",
    },
  );
  const session = new OpenModel("Prusa project.3mf", new NativeBlob([await file.arrayBuffer()]));
  try {
    expect(await session.opened).toEqual({
      status: "ready",
      format: "3mf",
      application: "PrusaSlicer-2.9.2",
      foreign: {
        rows: [
          { key: "layer_height", value: "0.15" },
          { key: "external_perimeter_extrusion_width", value: "100%" },
        ],
        purge: [0, 45, 120, 0],
        truncated: false,
      },
      plates: [
        { number: 1, name: null, items: 1, outside: 0 },
        { number: 2, name: null, items: 1, outside: 0 },
      ],
      warnings: 0,
      notes: 0,
    });
    const second = session.plates.find(({ sourceNumber }) => sourceNumber === 2)?.id;
    if (!second) throw new Error("Missing second authored plate");
    expect(await session.items(second, 0)).toEqual([
      { index: 1, name: "Block", printable: true, ref: { source: 0, plate: 2, index: 1 } },
    ]);
    const preview = await session.preview(second);
    if (preview?.result.status !== "ready") throw new Error("Missing plate preview");
    expect(preview.result.bodies.map(({ transform }) => transform?.[3])).toEqual([[10, 40, 0]]);
  } finally {
    session.close();
  }
}, 20_000);

test("a large painted project opens with counts and bounded settings, not geometry or paint", async () => {
  const file = new NativeBlob([await (await archive(10_000)).arrayBuffer()]);
  const session = new OpenModel("copies.3mf", file);
  try {
    expect(await session.opened).toEqual({
      status: "ready",
      format: "3mf",
      foreign: { rows: [{ key: "layer_height", value: "0.2" }], truncated: false },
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
    expect(end).toEqual([
      { index: 9999, name: "Block", printable: false, warning: true, ref: { source: 0, plate: 1, index: 9999 } },
    ]);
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
      { index: 0, name: null, printable: false, warning: true, ref: { source: 0, plate: 1, index: 0 } },
      { index: 1, name: null, printable: false, warning: true, ref: { source: 0, plate: 1, index: 1 } },
      { index: 2, name: "Block", printable: true, ref: { source: 0, plate: 1, index: 2 } },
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
    rows: [{ index: 100, name: "Block", printable: false, warning: true, ref: { source: 0, plate: 1, index: 100 } }],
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

function plate(number: number, ...instances: number[]) {
  return `<plate><metadata key="plater_id" value="${number}"/>${instances
    .map(
      (index) => `<model_instance><metadata key="object_id" value="8"/>
      <metadata key="instance_id" value="${index}"/></model_instance>`,
    )
    .join("")}</plate>`;
}

function authoredAssembly(second = 2) {
  const triangle = mesh(7, '<triangle v1="0" v2="1" v3="2" paint_seam="C"/>');
  return modelArchive(
    `<resources>${triangle}<object id="8" name="Kit"><components>
      <component objectid="7"/><component objectid="7" transform="-1 0 0 0 1 0 0 0 1 3 4 2"/>
    </components></object></resources>
    <build><item objectid="8" transform="1 0 0 0 1 0 0 0 1 9 12 0"/>
      <item objectid="8" printable="0" transform="0 1 0 -1 0 0 0 0 1 137 34 5"/>
      <item objectid="8" transform="1 0 0 0 1 0 0 0 1 170 50 1"/></build>`,
    {
      "Metadata/model_settings.config": `<config>${plate(1, 0)}${plate(second, 2, 1)}</config>`,
      [settings]: JSON.stringify({ printable_area: ["0x0", "100x0", "100x70", "0x70"], printer_model: "Kit printer" }),
    },
  );
}

const stl = new Blob([
  `solid Clip
    facet normal 0 0 1
      outer loop
        vertex 2 3 4
        vertex 4 3 4
        vertex 2 5 4
      endloop
    endfacet
  endsolid Clip`,
]);

function partWorker() {
  const replies: FromWorker[] = [];
  const side = new WorkerSide((reply) => replies.push(structuredClone(reply)));
  return {
    side,
    async send(message: ToWorker) {
      await side.receive(message);
      const reply = replies.at(-1);
      if (!reply) throw new Error("No worker reply");
      return reply;
    },
  };
}

function vertices({ geometry: { points }, transform }: ViewBody) {
  const out: number[][] = [];
  for (let i = 0; i < points.length; i += 3) {
    const point = Array.from(points.subarray(i, i + 3));
    out.push(
      transform
        ? transform[3].map(
            (at, axis) =>
              at + point.reduce((sum, coordinate, column) => sum + coordinate * (transform[column]?.[axis] ?? 0), 0),
          )
        : point,
    );
  }
  return out;
}

const movedVertices = [
  [
    [17, 34, 5],
    [17, 35, 5],
    [16, 34, 5],
  ],
  [
    [13, 37, 7],
    [13, 36, 7],
    [12, 37, 7],
  ],
];

test("moving a repeated 3MF assembly projects its exact source plate-local placement without editing either source", async () => {
  const { send } = partWorker();
  await send({ type: "open", name: "kit.3mf", file: await authoredAssembly() });
  const ref = { source: 0, plate: 2, index: 1 };
  const remaining = { added: [], excluded: [1] };
  const moved = { added: [ref], excluded: [] };
  expect(await send({ type: "items", plate: 2, offset: 0, id: 1, membership: remaining })).toEqual({
    type: "items",
    id: 1,
    rows: [{ index: 2, name: "Kit", printable: true, warning: true, ref: { ...ref, index: 2 } }],
  });
  expect(await send({ type: "items", plate: 1, offset: 1, id: 2, membership: moved })).toEqual({
    type: "items",
    id: 2,
    rows: [{ index: 1, name: "Kit", printable: false, warning: true, ref }],
  });
  const preview = await send({ type: "preview", id: 3, plate: 1, membership: moved });
  if (preview.type !== "preview" || preview.result.status !== "ready") throw new Error("No projected plate");
  expect(preview.result.bodies.map(({ id }) => String(id))).toEqual(["3mf:0:0", "3mf:0:1", "3mf:1:0", "3mf:1:1"]);
  expect(preview.result.bodies.slice(2).map(vertices)).toEqual(movedVertices);
  expect(preview.result.bodies[2]?.geometry).toBe(preview.result.bodies[3]?.geometry);
  expect(preview.settings.printer).toBe("Kit printer");

  const original = await send({ type: "preview", id: 4, plate: 2 });
  if (original.type !== "preview" || original.result.status !== "ready") throw new Error("No source plate");
  expect(original.result.bodies.map(({ id }) => String(id))).toEqual(["3mf:2:0", "3mf:2:1", "3mf:1:0", "3mf:1:1"]);
  expect(original.result.bodies.slice(2).map(vertices)).toEqual(movedVertices);
});

test("removing the last occurrence returns a framed empty plate and undo can still read the original", async () => {
  const { send } = partWorker();
  await send({ type: "open", name: "Clip.stl", file: stl });
  const membership = { excluded: [0], added: [] };
  expect(await send({ type: "items", id: 1, plate: 1, offset: 0, membership })).toEqual({
    type: "items",
    id: 1,
    rows: [],
  });
  expect(await send({ type: "preview", id: 2, plate: 1, membership })).toMatchObject({
    result: {
      status: "ready",
      bodies: [],
      area: [
        [-0.15, -0.15, 0],
        [1.15, 1.15, 0],
      ],
    },
  });
  const restored = await send({ type: "preview", id: 3, plate: 1 });
  if (restored.type !== "preview" || restored.result.status !== "ready") throw new Error("No original plate");
  expect(restored.result.bodies.map(vertices)).toEqual([
    [
      [2, 3, 4],
      [4, 3, 4],
      [2, 5, 4],
    ],
  ]);
});

test("an added 3MF retains its assembly geometry and reports warnings without adopting its printer settings", async () => {
  const { send } = partWorker();
  await send({ type: "open", name: "Clip.stl", file: stl });
  const file = await authoredAssembly();
  const first = { source: 4, plate: 1, index: 0 };
  const second = { source: 4, plate: 2, index: 2 };
  const third = { source: 4, plate: 2, index: 1 };
  expect(await send({ type: "load-parts", id: 1, source: 4, name: "Kit.3mf", file })).toEqual({
    type: "load-parts",
    id: 1,
    result: {
      status: "ready",
      parts: [first, second, third],
      notes: [],
      warnings: [{ kind: "paint", path, object: 7, attribute: "paint_seam", count: 1 }],
    },
  });
  expect(await send({ type: "items", id: 2, plate: null, offset: 0 })).toEqual({ type: "items", id: 2, rows: [] });
  const membership = { excluded: [], added: [third, first] };
  expect(await send({ type: "items", id: 3, plate: null, offset: 0, membership })).toMatchObject({
    rows: [
      { ref: third, printable: false, warning: true },
      { ref: first, printable: true, warning: true },
    ],
  });
  const preview = await send({ type: "preview", id: 4, plate: null, membership });
  if (preview.type !== "preview" || preview.result.status !== "ready") throw new Error("No added parts");
  expect(preview.result.bodies.map(({ id }) => String(id))).toEqual([
    "source:4:3mf:1:0",
    "source:4:3mf:1:1",
    "source:4:3mf:0:0",
    "source:4:3mf:0:1",
  ]);
  expect(preview.result.bodies.slice(0, 2).map(vertices)).toEqual(movedVertices);
  expect(preview.settings.printer).toBeNull();
});

test("projected pages apply exclusions first and then append new source occurrences in membership order", async () => {
  const { send } = partWorker();
  await send({ type: "open", name: "copies.3mf", file: await archive(102) });
  const a = { source: 1, plate: 1, index: 0 };
  const b = { source: 2, plate: 1, index: 0 };
  await send({ type: "load-parts", id: 1, source: 1, name: "One.stl", file: stl });
  await send({ type: "load-parts", id: 2, source: 2, name: "Two.stl", file: stl });
  const membership = { excluded: [0, 101], added: [b, a] };
  const page = await send({ type: "items", id: 3, plate: 1, offset: 0, membership });
  if (page.type !== "items") throw new Error("No projected rows");
  expect(page.rows).toHaveLength(100);
  expect(page.rows[0]?.ref).toEqual({ source: 0, plate: 1, index: 1 });
  expect(page.rows.at(-1)?.ref).toEqual({ source: 0, plate: 1, index: 100 });
  expect(await send({ type: "items", id: 4, plate: 1, offset: 100, membership })).toEqual({
    type: "items",
    id: 4,
    rows: [
      { index: 0, name: "Two.stl", printable: true, ref: b },
      { index: 0, name: "One.stl", printable: true, ref: a },
    ],
  });
});

test("an unresolved 3MF origin still displays originals but refuses to move or add that geometry", async () => {
  const { send } = partWorker();
  const file = await authoredAssembly(3);
  expect(await send({ type: "open", name: "Kit.3mf", file })).toMatchObject({
    result: { plates: [{ number: 1 }, { number: 3, acceptsParts: false }] },
  });
  expect(await send({ type: "items", id: 1, plate: 3, offset: 1 })).toEqual({
    type: "items",
    id: 1,
    rows: [{ index: 1, name: "Kit", printable: false, warning: true }],
  });
  const original = await send({ type: "preview", id: 2, plate: 3 });
  if (original.type !== "preview" || original.result.status !== "ready") throw new Error("No original projection");
  expect(original.result.bodies[2]?.transform?.[3]).toEqual([137, 34, 5]);
  const unknown = { added: [{ source: 0, plate: 3, index: 1 }], excluded: [] };
  const known = { added: [{ source: 0, plate: 1, index: 0 }], excluded: [] };
  expect(await send({ type: "preview", id: 3, plate: 1, membership: unknown })).toMatchObject({
    result: { status: "unavailable" },
  });
  expect(await send({ type: "preview", id: 4, plate: 3, membership: known })).toMatchObject({
    result: { status: "unavailable" },
  });
  expect(await send({ type: "load-parts", id: 5, source: 1, name: "Kit.3mf", file })).toEqual({
    type: "load-parts",
    id: 5,
    result: { status: "unplaced" },
  });
});

const stagedClip = { source: 1, plate: 1, index: 0 };

test("a copied assembly shares its source meshes and keeps separate body and occurrence IDs", async () => {
  const { send } = partWorker();
  await send({ type: "open", name: "Kit.3mf", file: await authoredAssembly() });
  const original = { source: 0, plate: 2, index: 1 };
  const copy = { ...original, copy: 7 };
  const transform = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
    [10, 0, 0],
  ] as const;
  const membership = { excluded: [], added: [copy], placements: [{ part: copy, transform }] };
  const items = await send({ type: "items", id: 1, plate: 2, offset: 0, membership });
  if (items.type !== "items") throw new Error("Missing occurrence list");
  expect(items.rows.filter(({ index }) => index === 1).map(({ ref }) => ref)).toEqual([original, copy]);
  const preview = await send({ type: "preview", id: 2, plate: 2, membership });
  if (preview.type !== "preview" || preview.result.status !== "ready") throw new Error("Missing assembly preview");
  const bodies = new Map(preview.result.bodies.map((body) => [String(body.id), body]));
  const before = bodies.get("3mf:1:0");
  const copied = bodies.get("copy:7:3mf:1:0");
  expect(copied?.geometry).toBe(before?.geometry);
  expect(before?.transform?.[3]).toEqual([17, 34, 5]);
  expect(copied?.transform?.[3]).toEqual([27, 34, 5]);
});

test.each(["stl", "3mf"] as const)(
  "a non-quarter turn of a %s preview fits the transformed vertices, not the old box",
  async (format) => {
    const { send } = partWorker();
    const file =
      format === "3mf"
        ? await modelArchive(
            `<resources><object id="7"><mesh><vertices>
        <vertex x="0" y="0" z="10"/><vertex x="10" y="10" z="0"/><vertex x="0" y="10" z="10"/>
        <vertex x="0" y="1000" z="-1000"/>
        </vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>
        </resources><build><item objectid="7"/></build>`,
            {},
          )
        : new Blob([
            "solid wedge\nfacet normal 0 0 1\nouter loop\nvertex 0 0 10\nvertex 10 10 0\nvertex 0 10 10\nendloop\nendfacet\nendsolid",
          ]);
    await send({ type: "open", name: `wedge.${format}`, file });
    const transform = plateSpaceEdit({ type: "rotate", degrees: [45, 0, 0] }, [
      [0, 0, 0],
      [10, 10, 10],
    ]);
    if (!transform) throw new Error("Missing quarter-half correction");
    const part = { source: 0, plate: 1, index: 0 };
    const reply = await send({
      type: "preview",
      id: 1,
      plate: 1,
      membership: { excluded: [], added: [], placements: [{ part, transform }] },
    });
    if (reply.type !== "preview" || reply.result.status !== "ready") throw new Error("Missing rotated wedge");
    const bounds = reply.result.occurrences[0]?.bounds;
    expect(bounds?.[0][2]).toBeCloseTo(5, 8);
    expect(bounds?.[1][2]).toBeCloseTo(5 + Math.sqrt(50), 8);
  },
);

test("a document correction composes after each assembly leaf without moving its siblings", async () => {
  const { send } = partWorker();
  await send({ type: "open", name: "Kit.3mf", file: await authoredAssembly() });
  const original = await send({ type: "preview", id: 1, plate: 2 });
  const placement = {
    part: { source: 0, plate: 2, index: 1 },
    transform: [
      [0, 1, 0],
      [-1, 0, 0],
      [0, 0, 1],
      [10, 20, 0],
    ],
  } as const;
  const changed = await send({
    type: "preview",
    id: 2,
    plate: 2,
    membership: { excluded: [], added: [], placements: [placement] },
  });
  if (original.type !== "preview" || original.result.status !== "ready") throw new Error("Missing source preview");
  if (changed.type !== "preview" || changed.result.status !== "ready") throw new Error("Missing edited preview");
  const before = original.result.bodies;
  const after = changed.result.bodies;
  expect(after.filter(({ id }) => String(id).startsWith("3mf:2:"))).toEqual(
    before.filter(({ id }) => String(id).startsWith("3mf:2:")),
  );
  expect(after.find(({ id }) => id === "3mf:1:0")?.transform?.[3]).toEqual([-24, 37, 5]);
  expect(after.map(({ id }) => id)).toEqual(before.map(({ id }) => id));
  const absent = await send({
    type: "preview",
    id: 3,
    plate: 2,
    membership: { excluded: [1], added: [], placements: [placement] },
  });
  expect(absent).toMatchObject({ result: { status: "unavailable" } });
});

test("an STL snapshot rejects unbound corrections before returning the original mesh with its edited transform", async () => {
  const { send } = partWorker();
  await send({ type: "open", name: "Main.stl", file: stl });
  const request = {
    type: "snapshot",
    id: 1,
    plate: 1,
    editorPlate: "plate1",
    plan: {
      limits: { features: [], maxInputBytes: 36, tools: 1 },
      edits: { materials: [0], layerHeights: [] },
      local: [],
    },
  } as const;
  const part = { source: 0, plate: 1, index: 0 };
  const transform: Transform = [
    [0, 1, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [10, 20, 0],
  ];
  const placement = { part, transform };
  for (const other of [part, { ...part, copy: 1 }, { ...part, plate: 2 }, stagedClip]) {
    expect(await send({ ...request, placements: [placement, { part: other, transform }] })).toEqual({
      type: "snapshot",
      id: 1,
      result: "geometry",
    });
  }
  const reply = await send({ ...request, placements: [placement] });
  if (reply.type !== "snapshot" || typeof reply.result === "string") throw new Error(JSON.stringify(reply));
  expect(JSON.parse(reply.result.plate)).toMatchObject({
    objects: [{ id: "i0", parts: [{ id: "i0.p0.f0", transform: [0, -1, 0, 10, 1, 0, 0, 20, 0, 0, 1, 0] }] }],
  });
});

const invalidProjections: readonly (readonly [string, PartMembership])[] = [
  ["a duplicate addition", { excluded: [], added: [stagedClip, stagedClip] }],
  ["a duplicate exclusion", { excluded: [0, 0], added: [stagedClip] }],
  ["a sparse list", { excluded: new Array<number>(1), added: [stagedClip] }],
  ["a missing occurrence", { excluded: [], added: [stagedClip, { ...stagedClip, index: 1 }] }],
  [
    "a non-finite placement",
    {
      excluded: [],
      added: [stagedClip],
      placements: [
        {
          part: stagedClip,
          transform: [
            [1, 0, 0],
            [0, 1, 0],
            [0, 0, 1],
            [Infinity, 0, 0],
          ],
        },
      ],
    },
  ],
];

test.each(invalidProjections)(
  "membership with %s never exposes a partial projection or the originals",
  async (_, membership) => {
    const { send } = partWorker();
    await send({ type: "open", name: "Main.stl", file: stl });
    await send({ type: "load-parts", id: 1, source: 1, name: "Clip.stl", file: stl });
    expect(await send({ type: "items", id: 2, plate: 1, offset: 0, membership })).toEqual({
      type: "items",
      id: 2,
      rows: [],
    });
    expect(await send({ type: "preview", id: 3, plate: 1, membership })).toMatchObject({
      result: { status: "unavailable" },
    });
  },
);

test("discarded staging frees the worker capacity without rebinding the source ID", async () => {
  const { send } = partWorker();
  await send({ type: "open", name: "Main.stl", file: stl });
  for (let source = 1; source <= 16; source++) {
    expect(await send({ type: "load-parts", id: source, source, name: "Clip.stl", file: stl })).toMatchObject({
      result: { status: "ready" },
    });
  }
  expect(await send({ type: "load-parts", id: 17, source: 17, name: "Clip.stl", file: stl })).toEqual({
    type: "load-parts",
    id: 17,
    result: { status: "capacity" },
  });
  expect(await send({ type: "discard-parts", id: 18, source: 16 })).toEqual({ type: "discard-parts", id: 18 });
  expect(await send({ type: "load-parts", id: 19, source: 16, name: "Clip.stl", file: stl })).toEqual({
    type: "load-parts",
    id: 19,
    result: { status: "invalid-source" },
  });
  const membership = { excluded: [], added: [{ source: 16, plate: 1, index: 0 }] };
  expect(await send({ type: "preview", id: 20, plate: 1, membership })).toMatchObject({
    result: { status: "unavailable" },
  });
  expect(await send({ type: "load-parts", id: 21, source: 18, name: "Clip.stl", file: stl })).toMatchObject({
    result: { status: "ready", parts: [{ source: 18, plate: 1, index: 0 }] },
  });
});

test("discarding a pending read cannot leave its geometry available to a later projection", async () => {
  const { send, side } = partWorker();
  await send({ type: "open", name: "Main.stl", file: stl });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  class HeldStl extends Blob {
    override async arrayBuffer() {
      started.resolve();
      await release.promise;
      return stl.arrayBuffer();
    }
  }
  const pending = send({ type: "load-parts", id: 1, source: 1, name: "Clip.stl", file: new HeldStl([]) });
  await started.promise;
  try {
    expect(await send({ type: "load-parts", id: 2, source: 2, name: "Clip.stl", file: stl })).toEqual({
      type: "load-parts",
      id: 2,
      result: { status: "capacity" },
    });
    await side.receive({ type: "discard-parts", id: 3, source: 1 });
  } finally {
    release.resolve();
  }
  expect(await pending).toEqual({ type: "load-parts", id: 1, result: { status: "discarded" } });
  expect(await send({ type: "load-parts", id: 4, source: 2, name: "Clip.stl", file: stl })).toMatchObject({
    result: { status: "ready", parts: [{ source: 2, plate: 1, index: 0 }] },
  });
  expect(
    await send({
      type: "preview",
      plate: null,
      id: 5,
      membership: { excluded: [], added: [{ source: 1, plate: 1, index: 0 }] },
    }),
  ).toMatchObject({ result: { status: "unavailable" } });
});

test("loading refuses an oversized review without truncating it or losing the primary model", async () => {
  const { send } = partWorker();
  await send({ type: "open", name: "Clip.stl", file: stl });
  expect(await send({ type: "load-parts", id: 1, source: 1, name: "Many.3mf", file: await archive(1_025) })).toEqual({
    type: "load-parts",
    id: 1,
    result: { status: "capacity" },
  });
  expect(
    await send({ type: "load-parts", id: 2, source: 2, name: "Broken.stl", file: new Blob(["broken"]) }),
  ).toMatchObject({
    result: { status: "damaged" },
  });
  expect(await send({ type: "items", plate: 1, id: 3, offset: 0 })).toEqual({
    type: "items",
    id: 3,
    rows: [{ index: 0, name: "Clip.stl", printable: true, ref: { source: 0, plate: 1, index: 0 } }],
  });
});

test("staged read failures leave the original intact and the next source can load", async () => {
  const { send, side } = partWorker();
  await send({ type: "open", name: "Main.stl", file: stl });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  class FailedRead extends Blob {
    override async arrayBuffer(): Promise<ArrayBuffer> {
      started.resolve();
      await release.promise;
      throw new RangeError("browser memory");
    }
  }
  const broken = new FailedRead([]);
  const pending = send({ type: "load-parts", id: 1, source: 1, name: "Clip.stl", file: broken });
  await started.promise;
  try {
    await side.receive({ type: "discard-parts", id: 2, source: 1 });
  } finally {
    release.resolve();
  }
  expect(await pending).toMatchObject({ result: { status: "discarded" } });
  expect(await send({ type: "load-parts", id: 3, source: 2, name: "Clip.stl", file: broken })).toMatchObject({
    result: { status: "capacity" },
  });
  expect(await send({ type: "load-parts", id: 4, source: 3, name: "Clip.stl", file: stl })).toMatchObject({
    result: { status: "ready", parts: [{ source: 3, plate: 1, index: 0 }] },
  });
  expect(await send({ type: "items", id: 5, plate: 1, offset: 0 })).toMatchObject({
    rows: [{ name: "Main.stl", ref: { source: 0, plate: 1, index: 0 } }],
  });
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
