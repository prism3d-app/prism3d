import { expect, test } from "bun:test";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js/lib/zip-core-native.js";
import { Archive, writeArchive } from "../../archive";
import { readThreeMf } from "../three-mf";

const encode = (value: string) => new TextEncoder().encode(value);
const namespace = "http://schemas.openxmlformats.org/package/2006/";
const type = "http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel";
const mime = "application/vnd.ms-package.3dmanufacturing-3dmodel+xml";
const root = "_rels/.rels";
const source = "3D/Plate.model";
const contentTypes = "[Content_Types].xml";
const types = (rows: string) => `<Types xmlns="${namespace}content-types">${rows}</Types>`;
const links = (rows: string) =>
  `<?xml version="1.0"?>\n<Relationships xmlns="${namespace}relationships">\n${rows}\n</Relationships>`;
const model = `<Relationship Id="root" Type="${type}" Target="/3d/plate.model"/>`;
const part = `<Relationship Id="other" Type="${type}" Target="Objects/block.model"/>`;
const component = "3D/Objects/block.model";
const nested = "3D/_rels/Plate.model.rels";
const core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02";
const production = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06";
const main = `<model xmlns="${core}" xmlns:p="${production}" requiredextensions="p">
  <resources><object id="1"><components><component objectid="2" p:path="/3D/Objects/block.model"/></components></object></resources>
  <build><item objectid="1"/></build>
</model>`;
const block = `<model xmlns="${core}"><resources><object id="2" name="Block"><mesh>
  <vertices><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/><vertex x="0" y="0" z="1"/></vertices>
  <triangles><triangle v1="0" v2="1" v3="2"/></triangles>
</mesh></object></resources></model>`;
const files = {
  [contentTypes]: types(`<Default Extension="model" ContentType="${mime}"/>`),
  [root]: links(model),
  [nested]: links(part),
  [component]: block,
  [source]: main,
};
const packed = (input: Record<string, string>) =>
  writeArchive(new Map(Object.entries(input).map(([name, content]) => [name, encode(content)])));
const read = async (other: Record<string, string>) => readThreeMf(await packed({ ...files, ...other }));

test("the root relationship selects the build, not the first or a hard-coded model path", async () => {
  const result = await read({ "Metadata/custom.config": "data" });
  if (result.status !== "ready") throw new Error(result.status);
  expect(result.paths.get(result.model)).toEqual(source);
  expect(result.items[0]?.parts[0]?.name).toEqual("Block");
  expect(result.metadata.get("metadata/custom.config")?.bytes).toEqual(encode("data"));
});

test("nested leaves point to their direct component occurrence even across model documents", async () => {
  const model = main
    .replace(
      "<resources>",
      `<resources><object id="3"><components>
      <component objectid="1"/><component objectid="1" transform="1 0 0 0 1 0 0 0 1 9 0 0"/>
    </components></object>`,
    )
    .replace('<item objectid="1"/>', '<item objectid="3"/>');
  const result = await read({ [source]: model });
  if (result.status !== "ready") throw new Error(result.status);
  const item = result.items[0];
  expect(item?.components.map((c) => [c.document, c.id, c.matrix[9]])).toEqual([
    ["3d/plate.model", 1, 0],
    ["3d/plate.model", 1, 9],
  ]);
  expect(item?.parts.map((p) => [p.component, p.document, p.id, p.matrix[9]])).toEqual([
    [0, "3d/objects/block.model", 2, 0],
    [1, "3d/objects/block.model", 2, 9],
  ]);
});

test("a path-specific MIME type overrides the extension and a root-relative target needs no leading slash", async () => {
  const result = await read({
    [contentTypes]: types(
      `<Default Extension="model" ContentType="x"/><Override PartName="/${source}" ContentType="${mime}"/>`,
    ),
    [root]: links(model.replace("/3d/", "3D/")),
  });
  expect(result).toMatchObject({ status: "ready", model: "3d/plate.model" });
});

test.each([
  ["external", part.replace("Id=", 'TargetMode="External" Id=')],
  ["foreign URL", part.replace("Objects", "https://other.test")],
  ["encoded path", part.replace("Objects", "%2e%2e")],
  ["double encoding", part.replace("Objects", "%252e%252e")],
  ["encoded slash", part.replace("Objects", "objects%2fchild")],
  ["encoded backslash", part.replace("Objects", "objects%5cchild")],
  ["encoded URL", part.replace("Objects", "file%3a")],
  ["invalid UTF-8", part.replace("Objects", "%ff")],
  ["traversal", part.replace("Objects", "../../outside")],
  ["absolute network path", part.replace("Objects", "//outside")],
  ["backslash", part.replace("Objects", "..\\outside")],
  ["fragment", part.replace("Objects", "plate#")],
])("blocks an %s reference even in a secondary relationship table", async (_label, row) => {
  expect(await read({ [nested]: links(row) })).toEqual({ status: "unsafe", at: nested });
});

test("declarations cannot define entities or request a stylesheet", async () => {
  for (const declaration of [`<!DOCTYPE doc [<!ENTITY name "root">]>`, `<?xml-stylesheet href="remote"?>`]) {
    const xml = files[root].replace("<Relationships", `${declaration}<Relationships`);
    expect(await read({ [root]: xml })).toEqual({ status: "unsafe", at: root });
  }
});

test("ambiguous, incomplete or damaged tables cannot select a model", async () => {
  for (const xml of [
    links(""),
    links(model + model),
    links(model + part),
    links(model.replace('Id="root"', "")),
    links(model.replace("plate.model", "lost.model")),
    links(model.replace("Target", "Type")),
    links(model).replace(namespace, "urn:other"),
    links(model).replace("Relationships", "Other"),
    links("not a relationship"),
    links(model).slice(0, -2),
  ]) {
    expect(await read({ [root]: xml })).toEqual({ status: "damaged", at: root });
  }
  for (const rows of [
    `<Default Extension="model" ContentType="text/plain"/>`,
    `<Unknown ContentType="other"/>`,
    `<Default Extension="model" ContentType="${mime}"/>`.repeat(2),
    `<Override PartName="/${source}" ContentType="${mime}"/>`.repeat(2),
  ]) {
    expect(await read({ [contentTypes]: types(rows) })).toEqual({ status: "damaged", at: contentTypes });
  }
  expect(await readThreeMf(await packed({}))).toEqual({ status: "damaged", at: "[content_types].xml" });
});

test("damaged ZIPs, unsafe paths and duplicate OPC names are refused before publishing any part", async () => {
  const zip = await packed(files);
  expect(await readThreeMf(zip.slice(0, -22))).toEqual({ status: "damaged", at: "" });
  expect(await read({ "../model": "bad" })).toEqual({ status: "unsafe", at: "" });
  expect(await read({ "3d/plate.model": "bad" })).toEqual({ status: "damaged", at: "3d/plate.model" });
  expect(await read({ "3D/other:part": "bad" })).toEqual({ status: "unsafe", at: "3D/other:part" });
  expect(await read({ "other.rels": links(part) })).toEqual({ status: "damaged", at: "other.rels" });
  expect(await read({})).toMatchObject({ status: "ready", model: "3d/plate.model" });
});

test("a corrupt unused part fails the whole package", async () => {
  const zip = new ZipWriter(new Uint8ArrayWriter(), { level: 0, useWebWorkers: false });
  for (const [path, text] of Object.entries(files)) await zip.add(path, new Uint8ArrayReader(encode(text)));
  const label = "Metadata/preview.png";
  const note = encode("Invented unreferenced data");
  await zip.add(label, new Uint8ArrayReader(note));
  const bytes = await zip.close();
  const start = bytes.findIndex((_, offset) => note.every((byte, index) => bytes[offset + index] === byte));
  if (start < 0) throw new Error("Missing note in fixture");
  bytes[start] = 0;
  expect(await readThreeMf(new Blob([bytes]))).toEqual({ status: "damaged", at: label });
});

test("bounds the file, entry count, expanded bytes, XML tables and paths separately", async () => {
  const zip = await packed({ ...files, "Metadata/note": "a".repeat(20_000) });
  for (const limits of [
    { bytes: 1, entries: 10 },
    { bytes: 10_000, entries: 10 },
    { bytes: 100_000, entries: 5 },
  ]) {
    expect(await readThreeMf(zip, limits)).toEqual({ status: "too-large", at: "", limit: "file" });
  }
  expect(await read({ [root]: "x".repeat(1024 * 1024 + 1) })).toEqual({ status: "too-large", at: root, limit: "file" });
  const long = "a".repeat(1025);
  expect(await read({ [long]: "" })).toEqual({ status: "too-large", at: long, limit: "file" });
});

test("empty folder records count against the budget and are only allowed for 3MF, never symlinks", async () => {
  const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  await zip.add("3D/", undefined, { directory: true });
  for (const [path, text] of Object.entries(files)) await zip.add(path, new Uint8ArrayReader(encode(text)));
  const file = new Blob([await zip.close()]);
  const limits = { entries: 5, bytes: 100_000 };
  expect(await readThreeMf(file)).toMatchObject({ status: "ready", model: "3d/plate.model" });
  expect(await readThreeMf(file, limits)).toEqual({ status: "too-large", at: "", limit: "file" });
  await expect(Archive.open(file, limits)).rejects.toMatchObject({ reason: "damaged", path: "3D/" });
  const bad = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  await bad.add(source, new Uint8ArrayReader(encode("outside")), { unixMode: 0o120777 });
  expect(await readThreeMf(new Blob([await bad.close()]))).toEqual({ status: "unsafe", at: source });
});

test("component translations and build rotations compose in document order, with all distances in mm", async () => {
  const item = `<item objectid="1" transform="0 1 0 -1 0 0 0 0 1 2 3 4"/>`;
  const reflected = `<item objectid="1" transform="-1 0 0 0 1 0 0 0 1 0 0 0" printable="false"/>`;
  const assembly = main
    .replace("<model ", '<model unit="centimeter" ')
    .replace("<component ", '<component transform="1 0 0 0 1 0 0 0 1 1 0 0" ')
    .replace('<item objectid="1"/>', item + reflected);
  const result = await read({
    [source]: assembly,
    [component]: block.replace("<model ", '<model unit="inch" '),
  });
  if (result.status !== "ready") throw new Error(result.status);
  const [first, second] = result.items;
  expect(first?.parts[0]?.matrix).toEqual([0, 1, 0, -1, 0, 0, 0, 0, 1, 20, 40, 40]);
  expect(first?.parts[0]?.mirrored).toBe(false);
  expect(second?.parts[0]?.matrix).toEqual([-1, 0, 0, 0, 1, 0, 0, 0, 1, -10, 0, 0]);
  expect(second).toMatchObject({ index: 1, printable: false });
  expect(second?.parts[0]?.mirrored).toBe(true);
  const mesh = first?.parts[0]?.mesh;
  expect(mesh?.points).toEqual(new Float32Array([25.4, 0, 0, 0, 25.4, 0, 0, 0, 25.4]));
  expect(mesh?.triangles).toEqual(new Uint32Array([0, 1, 2]));
  expect(second?.parts[0]?.mesh === mesh).toBe(true);
});

test("local components retain distinct object identities and positions", async () => {
  const definition = block.slice(block.indexOf("<object"), block.indexOf("</resources>"));
  const local = main
    .replace("<resources>", `<resources>${definition}`)
    .replace(' p:path="/3D/Objects/block.model"', "");
  const result = await read({ [source]: local });
  if (result.status !== "ready") throw new Error(result.status);
  expect(result.items[0]?.id).toBe(1);
  expect(result.items[0]?.parts[0]).toMatchObject({ id: 2, document: "3d/plate.model", name: "Block" });
});

test("display names are not package paths", async () => {
  const result = await read({ [component]: block.replace("Block", "Block #2: 50% scale?") });
  if (result.status !== "ready") throw new Error(result.status);
  expect(result.items[0]?.parts[0]?.name).toBe("Block #2: 50% scale?");
});

test("literal ZIP filenames and escaped relationship targets resolve to the same named part", async () => {
  const file = "Block #2 50% scale.model";
  const reference = encodeURIComponent(file);
  const data = {
    ...files,
    [source]: main.replace("block.model", reference),
    [nested]: links(part.replace("block.model", reference)),
    [`3D/Objects/${file}`]: block,
    "Metadata/Photo #1?.png": "unused",
  };
  const result = await readThreeMf(await packed(data));
  if (result.status !== "ready") throw new Error(result.status);
  expect(result.items[0]?.parts[0]?.document).toBe("3d/objects/block #2 50% scale.model");
  expect((await read({ [`3D/Objects/${reference}`]: block })).status).toBe("unsafe");
});

test("retain credit, sparse face attributes and unknown extensions without interpreting them as geometry", async () => {
  const model = main.replace('requiredextensions="p"', 'xmlns:a="urn:extra" requiredextensions="p a"').replace(
    "<resources>",
    `<metadata name="Designer">Case &amp; Clip</metadata>
    <resources><a:unknown><object id="1">not a shape</object></a:unknown>`,
  );
  const painted = block
    .replace("<object ", '<object type="support" pid="1" ')
    .replace("<triangles>", '<triangles><triangle v1="0" v2="0" v3="1"/>')
    .replace('v3="2"', 'v3="2" paint_color="0C" paint_seam="4"');
  const result = await read({ [source]: model, [component]: painted });
  if (result.status !== "ready") throw new Error(result.status);
  const doc = result.documents.get(result.model);
  expect(doc?.metadata.get("Designer")).toBe("Case & Clip");
  expect(doc?.unsupported).toEqual(new Set(["xmlns:a", "a:unknown"]));
  expect(result.documents.get("3d/objects/block.model")?.unsupported).toEqual(
    new Set(["object:support", "object:pid"]),
  );
  const mesh = result.items[0]?.parts[0]?.mesh;
  expect(mesh?.skippedFaces).toEqual(new Uint32Array([0]));
  expect([...(mesh?.attributes.get("paint_color") ?? [])]).toEqual([[0, "0C"]]);
  expect([...(mesh?.attributes.get("paint_seam") ?? [])]).toEqual([[0, "4"]]);
});

test("face attributes retain their XML namespace instead of trusting a prefix", async () => {
  const painted = block.replace(
    '<triangle v1="0" v2="1" v3="2"/>',
    `<triangle v1="0" v2="1" v3="2" xmlns:m="urn:a" m:color="4" xmlns:q="urn:q" q:color="1"/>
     <triangle v1="0" v2="1" v3="2" xmlns:m="urn:b" m:color="8"/>`,
  );
  const result = await read({ [component]: painted });
  if (result.status !== "ready") throw new Error(result.status);
  const columns = result.items[0]?.parts[0]?.mesh.attributes;
  expect(columns?.size).toBe(3);
  expect(columns?.get("{urn:q}color")?.namespace).toBe("urn:q");
  expect([...(columns?.get("{urn:a}color") ?? [])]).toEqual([[0, "4"]]);
  expect([...(columns?.get("{urn:b}color") ?? [])]).toEqual([[1, "8"]]);
});

test("do not follow undeclared production models, external paths or XML directives", async () => {
  for (const other of [
    { [nested]: links("") },
    { [source]: main.replace("/3D/Objects/", "https://other.invalid/") },
    { [source]: main.replace(production, "urn:wrong") },
    { [component]: `<!DOCTYPE model>${block}` },
    { [source]: main.replace("<resources>", '<resources><texture path="../../secret"/>') },
  ]) {
    expect((await read(other)).status).toBe("unsafe");
  }
});

test("malformed resources never expose a partial build", async () => {
  for (const damaged of [
    block.replace("<model ", '<model unit="mile" '),
    block.replace("model ", "scene "),
    block.replace("<mesh>", "<mesh></mesh><mesh>"),
    block.replace("<resources>", "<resources/></model>"),
    block.replace("<resources>", "<resources/><resources>"),
    block.replace("<resources>", "<build/><resources>"),
    block.replace("<resources>", "oops<resources>"),
    block.replace("<object", '<object id="4"><components/></object><object'),
    block.replace("<vertices>", "<triangles>").replace("</vertices>", "</triangles>"),
    block.replace('<vertex x="1"', '<vertex x="1e999"'),
    block.replace('<vertex x="1"', '<vertex x="NaN"'),
    block.replace('id="2"', 'id="0"'),
    block.replace('v3="2"', 'v3="-1"'),
    block.replace('v3="2"', 'v3="3"'),
    block.replace('v3="2"', 'v3="1"'),
    block.replace("</model>", ""),
  ]) {
    expect((await read({ [component]: damaged })).status).toBe("damaged");
  }
});

test("missing objects, cycles and invalid instance transforms are not repaired by guessing", async () => {
  for (const malformed of [
    main.replace('objectid="1"', 'objectid="3"'),
    main.replace('objectid="2" p:path="/3D/Objects/block.model"', 'objectid="1"'),
    main.replace("<item ", '<item printable="sometimes" '),
    main.replace("<item ", '<item transform="1 2 3" '),
    main.replace("<item ", '<item transform="1 0 0 0 0 0 0 0 1 0 0 0" '),
    main.replace("<item ", '<item transform="1 0 0 0 1 0 0 0 1 10000000 0 0" '),
    main.replace('<item objectid="1"/>', ""),
  ]) {
    expect((await read({ [source]: malformed })).status).toBe("damaged");
  }
});

test("an empty build with toolpaths is distinguishable from a mixed package and an empty build without them", async () => {
  const sliced = { "Metadata/plate_1.gcode": "G1 X1 Y2" };
  const empty = main.replace('<item objectid="1"/>', "");
  expect((await read({ [source]: empty })).status).toBe("damaged");
  const preview = await read({ ...sliced, [source]: empty });
  expect(preview).toMatchObject({ status: "ready", items: [] });
  const mixed = await read(sliced);
  if (mixed.status !== "ready") throw new Error(mixed.status);
  expect(mixed.items).toHaveLength(1);
  expect(mixed.paths.get("metadata/plate_1.gcode")).toBe("Metadata/plate_1.gcode");
  expect(mixed.metadata.has("metadata/plate_1.gcode")).toBe(false);
});

test("bound model input and expansion independently, including instances of shared geometry", async () => {
  const two = main.replace("</build>", '<item objectid="1"/></build>');
  const file = await packed({ ...files, [source]: two });
  const limits = { bytes: 10_000, entries: 5 };
  for (const geometry of [{ objects: 1 }, { points: 2 }, { triangles: 0 }, { metadata: 4 }]) {
    expect(await readThreeMf(file, { ...limits, geometry })).toMatchObject({
      status: "too-large",
      limit: Object.keys(geometry)[0],
    });
  }
  for (const build of [{ instances: 3 }, { triangles: 1 }]) {
    expect(await readThreeMf(file, { ...limits, build })).toMatchObject({
      status: "too-large",
      limit: Object.keys(build)[0],
    });
  }
  const oversized = block.replace("Block", "a".repeat(35_000));
  expect((await read({ [component]: oversized })).status).toBe("too-large");
});

test("face values have a separate byte and count budget and do not consume model metadata", async () => {
  const painted = block.replace('v3="2"', 'v3="2" paint_color="1C"');
  const file = await packed({ ...files, [component]: painted });
  const limits = { bytes: 10_000, entries: 5 };
  for (const paint of [{ bytes: 12 }, { columns: 0 }, { values: 0 }]) {
    expect(await readThreeMf(file, { ...limits, paint })).toEqual({
      status: "too-large",
      limit: "paint",
      at: component,
    });
  }
  expect((await readThreeMf(file, { ...limits, geometry: { annotations: 0 } })).status).toBe("ready");
});

test("the long-attribute allowance is confined to triangles and stops at two MiB", async () => {
  const painted = (code: string) => read({ [component]: block.replace('v3="2"', `v3="2" paint_color="${code}"`) });
  const code = "4".repeat(2 * 1024 * 1024 - 1);
  const result = await painted(code);
  if (result.status !== "ready") throw new Error(result.status);
  const values = result.items[0]?.parts[0]?.mesh.attributes.get("paint_color");
  expect([...(values ?? [])][0]?.[1].length).toBe(2097151);
  expect(await painted(`${code}44`)).toEqual({ status: "too-large", limit: "paint", at: component });
  const long = model.replace('Id="root"', `Id="${"y".repeat(36000)}"`);
  expect((await read({ [root]: links(long) })).status).toBe("too-large");
});

async function millionFaces(colors: readonly string[]) {
  const triangle = `<triangle v1="0" v2="1" v3="2"/>`;
  const [before = "", after = ""] = block.split(triangle);
  const batch = encode(
    colors
      .map((code) => `<triangle v1="0" v2="1" v3="2" paint_color="${code}"/>`)
      .join("")
      .repeat(250),
  );
  const item = `<item objectid="1"/>`;
  const assembly = main.replace(item, item.repeat(40));
  const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  for (const [path, data] of Object.entries({ ...files, [source]: assembly })) {
    if (path !== component) await zip.add(path, new Uint8ArrayReader(encode(data)));
  }
  let remaining = 1000;
  await zip.add(
    component,
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encode(before));
      },
      pull(controller) {
        if (remaining-- > 0) controller.enqueue(batch);
        else {
          controller.enqueue(encode(after));
          controller.close();
        }
      },
    }),
  );
  return new Blob([await zip.close()]);
}

test("one million painted faces can be placed forty times without duplicating their data", async () => {
  const colors = ["4", "8", "0C", "1C"];
  const result = await readThreeMf(await millionFaces(colors));
  if (result.status !== "ready") throw new Error(result.status);
  const meshes = result.items.map((build) => build.parts[0]?.mesh);
  expect(meshes).toHaveLength(40);
  expect(new Set(meshes).size).toBe(1);
  const mesh = meshes[0];
  expect(mesh?.triangles.length).toBe(3_000_000);
  const column = mesh?.attributes.get("paint_color");
  let count = 0;
  for (const [face, value] of column ?? []) {
    if (face !== count || value !== colors[count % 4]) throw new Error(`Wrong color on face ${face}`);
    count++;
  }
  expect(count).toBe(1_000_000);
}, 30_000);

test("read several large plate meshes while streaming past embedded toolpaths", async () => {
  const triangle = `<triangle v1="0" v2="1" v3="2"/>`;
  const geometry = block.replace(triangle, triangle.repeat(50_000));
  const item = `<item objectid="1"/>`;
  const group = `<object id="1"><components><component objectid="2" p:path="/3D/Objects/block.model"/></components></object>`;
  const ids = [1, 2, 3, 4];
  const assembly = main
    .replace(group, ids.map((id) => group.replace('id="1"', `id="${id}"`).replace("block", `block${id}`)).join(""))
    .replace(item, ids.map((id) => `<item objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${id * 300} 0 0"/>`).join(""));
  const listed = links(ids.map((id) => part.replace("other", `other${id}`).replace("block", `block${id}`)).join(""));
  const plates = ids.map(
    (id) =>
      `<plate><metadata key="plater_id" value="${id}"/><model_instance><metadata key="object_id" value="${id}"/></model_instance></plate>`,
  );
  const data = new Map([
    [source, encode(assembly)],
    [root, encode(files[root])],
    [nested, encode(listed)],
    [contentTypes, encode(files[contentTypes])],
    ["Metadata/model_settings.config", encode(`<config>${plates.join("")}</config>`)],
  ]);
  const bytes = encode(geometry);
  const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  const toolpath = encode("G1 X0 Y1\n".repeat(128 * 1024));
  for (const [path, value] of data) await zip.add(path, new Uint8ArrayReader(value));
  for (const id of ids) {
    await zip.add(`3D/Objects/block${id}.model`, new Uint8ArrayReader(bytes));
    let chunks = 64;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunks-- > 0) controller.enqueue(toolpath);
        else controller.close();
      },
    });
    await zip.add(`Metadata/plate_${id}.gcode`, stream);
  }
  const result = await readThreeMf(new Blob([await zip.close()]));
  if (result.status !== "ready") throw new Error(result.status);
  expect(result.items.map((build) => build.parts[0]?.mesh.triangles.length)).toEqual([150000, 150000, 150000, 150000]);
  expect(result.items.map((build) => build.parts[0]?.matrix[9])).toEqual([300, 600, 900, 1200]);
  expect([...result.metadata.keys()]).toEqual(["metadata/model_settings.config"]);
}, 30_000);
