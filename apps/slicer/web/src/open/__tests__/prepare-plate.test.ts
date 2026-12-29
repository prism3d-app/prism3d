import { expect, test } from "bun:test";
import { Archive, writeArchive } from "@prism3d/shared/archive";
import { readStl } from "@prism3d/shared/stl";
import { readThreeMf } from "@prism3d/shared/three-mf";
import { preparedAnswer } from "../prepared-plate";
import { type FromWorker, WorkerSide } from "../worker-side";

const mime = "application/vnd.ms-package.3dmanufacturing-3dmodel+xml";
const modelRel = "http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel";
const sourcePath = "3D/Geometry.model";
const preparedPath = "3D/3dmodel.model";
const bytes = (text: string) => new TextEncoder().encode(text);
const core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02";
const typesNs = "http://schemas.openxmlformats.org/package/2006/content-types";
const relsNs = "http://schemas.openxmlformats.org/package/2006/relationships";

const mesh = `<mesh><vertices>
  <vertex x="123456" y="321" z="-99"/>
  <vertex x="0" y="0" z="0"/><vertex x="2" y="0" z="0"/><vertex x="0" y="3" z="0"/><vertex x="0" y="0" z="4"/>
  </vertices><triangles><triangle v1="1" v2="3" v3="2"/><triangle v1="1" v2="2" v3="4"/>
  <triangle v1="1" v2="4" v3="3"/><triangle v1="2" v2="3" v3="4"/></triangles></mesh>`;
const object = `<object id="7" name="private object name">${mesh}</object>`;
const plainItem = `<item objectid="7"/>`;

function threeMf(resources: string, build: string, extras?: Record<string, string>, unit = "millimeter") {
  return writeArchive(
    new Map<string, Uint8Array>([
      [
        "[Content_Types].xml",
        bytes(`<Types xmlns="${typesNs}"><Default Extension="model" ContentType="${mime}"/></Types>`),
      ],
      [
        "_rels/.rels",
        bytes(
          `<Relationships xmlns="${relsNs}"><Relationship Id="source" Type="${modelRel}" Target="/${sourcePath}"/></Relationships>`,
        ),
      ],
      [
        sourcePath,
        bytes(
          `<model xmlns="${core}" unit="${unit}"><metadata name="Title">private title</metadata><resources>${resources}</resources><build>${build}</build></model>`,
        ),
      ],
      ...Object.entries(extras ?? {}).map(([path, text]): [string, Uint8Array] => [path, bytes(text)]),
    ]),
  );
}

async function open(name: string, file: Blob) {
  const replies: FromWorker[] = [];
  const side = new WorkerSide((reply) => replies.push(reply));
  await side.receive({ type: "open", name, file });
  expect(replies[0]).toMatchObject({ type: "opened", result: { status: "ready" } });
  return { side, replies };
}

async function prepared(file: Blob, name = "source.3mf", plate = 1) {
  const { side, replies } = await open(name, file);
  await side.receive({ type: "prepare-plate", id: 12, plate });
  const reply = replies.at(-1);
  if (reply?.type !== "prepare-plate") throw new Error("Missing preparation answer");
  expect(reply.id).toBe(12);
  return reply.result;
}

function binaryStl(header: string, attribute = 0, count = 1) {
  const trailer = "private binary trailer";
  const data = new Uint8Array(84 + count * 50 + trailer.length);
  data.set(bytes(header));
  data.set(bytes(trailer), 84 + count * 50);
  const view = new DataView(data.buffer);
  view.setUint32(80, count, true);
  for (let i = 0; i < count; i++) {
    const at = 84 + i * 50;
    view.setFloat32(at, NaN, true); // The original normal is not geometry.
    view.setFloat32(at + 24, 12, true);
    view.setFloat32(at + 40, 11, true);
    view.setUint16(at + 48, attribute, true);
  }
  return new Blob([data]);
}

test("binary STL is rebuilt from checked corners, with a computed normal and no source header or trailer", async () => {
  const result = await prepared(binaryStl("solid private header"), "source.stl");
  if (result.status !== "ready") throw new Error(result.status);
  expect(result.encoding).toBe("stl");
  const output = await result.file.arrayBuffer();
  expect(output.byteLength).toBe(134);
  expect(new Uint8Array(output, 0, 80)).toEqual(new Uint8Array(80));
  const view = new DataView(output);
  expect(view.getUint32(80, true)).toBe(1);
  expect([84, 88, 92].map((at) => view.getFloat32(at, true))).toEqual([0, 0, 1]);
  expect(view.getUint16(132, true)).toBe(0);
  expect(readStl(new Uint8Array(output), 1)).toEqual({
    status: "ready",
    points: new Float32Array([0, 0, 0, 12, 0, 0, 0, 11, 0]),
    skipped: 0,
    hasAttributes: false,
  });
});

test("STL attributes and inherited material are refused rather than sent as plain geometry", async () => {
  for (const file of [binaryStl("facet color", 9), binaryStl("COLOR=1234")]) {
    expect(await prepared(file, "source.stl")).toEqual({ status: "unsupported" });
  }
  expect(await prepared(binaryStl(""), "source.stl", 2)).toEqual({ status: "unavailable" });
});

test("STL preparation has its own cap without changing what opens", async () => {
  expect(await prepared(binaryStl("", 0, 671_088), "source.stl")).toEqual({ status: "too-large" });
});

test.each([new RangeError("capacity"), new Error("source changed")])(
  "a failed preparation leaves the existing worker model usable: %s",
  async (error) => {
    class Changed extends Blob {
      override slice(): Blob {
        throw error;
      }
    }
    const file = new Changed([await binaryStl("").arrayBuffer()]);
    const { side, replies } = await open("source.stl", file);
    await side.receive({ type: "prepare-plate", id: 1, plate: 1 });
    expect(replies.at(-1)).toEqual({
      type: "prepare-plate",
      id: 1,
      result: { status: error instanceof RangeError ? "too-large" : "unavailable" },
    });
    await side.receive({ type: "items", id: 2, plate: 1, offset: 0 });
    expect(replies.at(-1)).toMatchObject({ type: "items", id: 2, rows: [{ index: 0 }] });
  },
);

test("only bounded Blob answers with a known encoding can become ready to submit", () => {
  const file = new Blob(["data"]);
  for (const value of [
    null,
    { status: "ready" },
    { status: "ready", file, encoding: "step" },
    { status: "ready", file: "data", encoding: "stl" },
    { status: "ready", file: new Blob(), encoding: "stl" },
  ]) {
    expect(preparedAnswer(value)).toEqual({ status: "unavailable" });
  }
  expect(preparedAnswer({ status: "ready", file, encoding: "three_mf" })).toEqual({
    status: "ready",
    encoding: "three_mf",
    file,
  });
});

test("only one preparation allocates at a time without preventing preview", async () => {
  const { side, replies } = await open("source.stl", binaryStl(""));
  const first = side.receive({ type: "prepare-plate", id: 1, plate: 1 });
  await side.receive({ type: "prepare-plate", id: 2, plate: 1 });
  await side.receive({ type: "preview", id: 3, plate: 1 });
  await first;
  expect(replies).toContainEqual({ type: "prepare-plate", id: 2, result: { status: "unavailable" } });
  expect(replies.find((reply) => "id" in reply && reply.id === 1)).toMatchObject({ result: { status: "ready" } });
  expect(replies.find((reply) => "id" in reply && reply.id === 3)).toMatchObject({ result: { status: "ready" } });
});

test("3MF writes Orca's three geometry parts, baking placements and keeping only printable mesh occurrences", async () => {
  const resources = `${object}<object id="8" type="model">${mesh}</object>
    <object id="9"><components><component objectid="7" transform="1 0 0 0 1 0 0 0 1 1 0 0"/></components></object>`;
  const build = `<item objectid="9" transform="0 1 0 1 0 0 0 0 1 33 27 0"/><item objectid="7" transform="1 0 0 0 1 0 0 0 1 60 5 0"/><item objectid="8" printable="false"/>`;
  const source = await threeMf(resources, build, { "Metadata/thumbnail.png": "private thumbnail" }, "centimeter");
  expect(await prepared(source, "source.3mf", 2)).toEqual({ status: "unavailable" });
  const result = await prepared(source);
  if (result.status !== "ready") throw new Error(result.status);
  expect(result.encoding).toBe("three_mf");
  const archive = await Archive.open(result.file, { entries: 3, bytes: 16 * 1024 * 1024 });
  expect(archive.paths).toEqual(["[Content_Types].xml", "_rels/.rels", preparedPath]);
  const decoder = new TextDecoder();
  expect(decoder.decode(await archive.read("[Content_Types].xml"))).toBe(
    `<Types xmlns="${typesNs}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="${mime}"/></Types>`,
  );
  expect(decoder.decode(await archive.read("_rels/.rels"))).toBe(
    `<Relationships xmlns="${relsNs}"><Relationship Id="model" Type="${modelRel}" Target="/${preparedPath}"/></Relationships>`,
  );
  const projected = await readThreeMf(result.file);
  if (projected.status !== "ready") throw new Error(projected.status);
  expect(projected.metadata.size).toBe(0);
  expect(projected.documents.get(projected.model)?.metadata.size).toBe(0);
  expect(projected.items.map(({ id, name }) => [id, name])).toEqual([
    [1, null],
    [2, null],
  ]);
  const [mirrored, translated] = projected.items.map((item) => item.parts[0]?.mesh);
  expect(mirrored?.points).toEqual(new Float32Array([330, 280, 0, 330, 300, 0, 360, 280, 0, 330, 280, 40]));
  expect(mirrored?.triangles).toEqual(new Uint32Array([0, 1, 2, 0, 3, 1, 0, 2, 3, 1, 3, 2]));
  expect(translated?.points).toEqual(new Float32Array([600, 50, 0, 620, 50, 0, 600, 80, 0, 600, 50, 40]));
});

test.each([
  ["paint", object.replace('v1="1"', 'v1="1" paint_color="red"'), plainItem],
  ["material", object.replace('id="7"', 'id="7" pid="8" pindex="1"'), plainItem],
  ["non-model type", object.replace('id="7"', 'id="7" type="support"'), plainItem],
  [
    "an ignored extension attribute",
    object.replace('id="7"', 'id="7" xmlns:x="urn:extra" x:role="negative"'),
    plainItem,
  ],
  ["a lifted object", object, `<item objectid="7" transform="1 0 0 0 1 0 0 0 1 0 0 1"/>`],
  ["an object below the bed", object, `<item objectid="7" transform="1 0 0 0 1 0 0 0 1 0 0 -1"/>`],
  ["coordinates outside the adapter bounds", object, `<item objectid="7" transform="1 0 0 0 1 0 0 0 1 12000 0 0"/>`],
  ["collapsed placement", object, `<item objectid="7" transform="0.000000000001 0 0 0 1 0 0 0 1 100 0 0"/>`],
  [
    "a multi-part object",
    `${object}<object id="9"><components><component objectid="7"/><component objectid="7"/></components></object>`,
    `<item objectid="9"/>`,
  ],
])("3MF preparation refuses %s that the editor can open", async (_reason, resources, build) => {
  expect(await prepared(await threeMf(resources, build))).toEqual({ status: "unsupported" });
});

test.each([
  {
    "Metadata/model_settings.config": `<config><object id="7"><part id="7" subtype="negative_part"/></object></config>`,
  },
  { "Metadata/project_settings.config": JSON.stringify({ machine_start_gcode: "private hook" }) },
  { "Metadata/instructions.txt": "private text" },
])("3MF preparation refuses sidecar contents %#", async (extras) => {
  expect(await prepared(await threeMf(object, plainItem, extras))).toEqual({ status: "unsupported" });
});

test("a selected desktop plate cannot fall back to exporting the first plate or the entire source build", async () => {
  const plate = (number: number, copy: number) => `<plate><metadata key="plater_id" value="${number}"/>
    <model_instance><metadata key="object_id" value="7"/><metadata key="instance_id" value="${copy}"/></model_instance></plate>`;
  const file = await threeMf(object, plainItem.repeat(2), {
    "Metadata/model_settings.config": `<config>${plate(1, 0)}${plate(2, 1)}</config>`,
  });
  const { side, replies } = await open("source.3mf", file);
  expect(replies[0]).toMatchObject({
    result: {
      plates: [
        { number: 1, items: 1 },
        { number: 2, items: 1 },
      ],
    },
  });
  await side.receive({ type: "prepare-plate", id: 47, plate: 2 });
  expect(replies.at(-1)).toEqual({ type: "prepare-plate", id: 47, result: { status: "unsupported" } });
});

const layoutPlate = (number: number, copy: number, extra = "") =>
  `<plate><metadata key="plater_id" value="${number}"/>${extra}
   <model_instance><metadata key="object_id" value="7"/><metadata key="instance_id" value="${copy}"/></model_instance></plate>`;
const authoredBed = { printable_area: ["0x0", "200x0", "200x100", "0x100"] };

function geometryWithLayout(config: string, profile = authoredBed) {
  const shape = object.replace('x="123456" y="321" z="-99"', 'x="0" y="0" z="0"');
  return threeMf(
    shape,
    `<item objectid="7" transform="1 0 0 0 1 0 0 0 1 8 6 0"/>
     <item objectid="7" transform="1 0 0 0 1 0 0 0 1 270 17 0"/>`,
    { "Metadata/model_settings.config": config, "Metadata/project_settings.config": JSON.stringify(profile) },
  );
}

test("geometry-only layout prepares just the chosen plate at its own bed origin", async () => {
  const original = await geometryWithLayout(`<config>${layoutPlate(1, 0)}${layoutPlate(2, 1)}</config>`);
  const result = await prepared(original, "source.3mf", 2);
  if (result.status !== "ready") throw new Error(result.status);
  const inspected = await readThreeMf(result.file);
  if (inspected.status !== "ready") throw new Error(inspected.status);
  expect(inspected.metadata.size).toBe(0);
  expect(inspected.items).toHaveLength(1);
  expect(inspected.items[0]?.parts[0]?.mesh.points).toEqual(
    new Float32Array([30, 17, 0, 32, 17, 0, 30, 20, 0, 30, 17, 4]),
  );
});

test.each([
  {
    layout: `<config>${layoutPlate(1, 0, '<metadata key="layer_height" value="0.1"/>')}${layoutPlate(2, 1)}</config>`,
    profile: authoredBed,
  },
  {
    layout: `<config>${layoutPlate(1, 0)}${layoutPlate(2, 1)}</config>`,
    profile: { ...authoredBed, machine_start_gcode: "private hook" },
  },
  {
    layout: `<config>${layoutPlate(1, 0)}${layoutPlate(2, 1)}<object id="7"><part id="7" subtype="negative_part"/></object></config>`,
    profile: authoredBed,
  },
])("multi-plate preparation still refuses layout files with slicing semantics %#", async ({ layout, profile }) => {
  expect(await prepared(await geometryWithLayout(layout, profile), "source.3mf", 2)).toEqual({ status: "unsupported" });
});

test("3MF limits expanded occurrences and returns no upload when no object is printable", async () => {
  expect(await prepared(await threeMf(object, plainItem.repeat(20_000)))).toEqual({ status: "too-large" });
  expect(await prepared(await threeMf(object, `<item objectid="7" printable="0"/>`))).toEqual({
    status: "unavailable",
  });
}, 20_000);
