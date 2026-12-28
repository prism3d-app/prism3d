import { expect, test } from "bun:test";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js/lib/zip-core-native.js";
import { Archive, writeArchive } from "../../archive";
import { readThreeMfPackage } from "../three-mf";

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
const main = `<model unit="millimeter"/>`;
const files = {
  [contentTypes]: types(`<Default Extension="model" ContentType="${mime}"/>`),
  [root]: links(model),
  [nested]: links(part),
  [component]: "<model/>",
  [source]: main,
};
const packed = (input: Record<string, string>) =>
  writeArchive(new Map(Object.entries(input).map(([name, content]) => [name, encode(content)])));
const read = async (other: Record<string, string>) => readThreeMfPackage(await packed({ ...files, ...other }));

test("the root relationship selects the build, not the first or a hard-coded model path", async () => {
  const result = await read({ "Metadata/custom.config": "data" });
  if (result.status !== "ready") throw new Error(result.status);
  expect(result.model).toEqual({ path: source, bytes: encode(main) });
  expect(result.parts.get("3d/objects/block.model")).toEqual({ path: component, bytes: encode("<model/>") });
  expect(result.parts.get("metadata/custom.config")?.bytes).toEqual(encode("data"));
});

test("a path-specific MIME type overrides the extension and a root-relative target needs no leading slash", async () => {
  const result = await read({
    [contentTypes]: types(
      `<Default Extension="model" ContentType="x"/><Override PartName="/${source}" ContentType="${mime}"/>`,
    ),
    [root]: links(model.replace("/3d/", "3D/")),
  });
  expect(result).toMatchObject({ status: "ready", model: { path: source } });
});

test.each([
  ["external", part.replace("Id=", 'TargetMode="External" Id=')],
  ["foreign URL", part.replace("Objects", "https://other.test")],
  ["encoded path", part.replace("Objects", "%2e%2e")],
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
  expect(await readThreeMfPackage(await packed({}))).toEqual({ status: "damaged", at: "[content_types].xml" });
});

test("damaged ZIPs, unsafe paths and duplicate OPC names are refused before publishing any part", async () => {
  const zip = await packed(files);
  expect(await readThreeMfPackage(zip.slice(0, -22))).toEqual({ status: "damaged", at: "" });
  expect(await read({ "../model": "bad" })).toEqual({ status: "unsafe", at: "" });
  expect(await read({ "3d/plate.model": "bad" })).toEqual({ status: "damaged", at: "3d/plate.model" });
  expect(await read({ "3D/other:part": "bad" })).toEqual({ status: "unsafe", at: "3D/other:part" });
  expect(await read({ "other.rels": links(part) })).toEqual({ status: "damaged", at: "other.rels" });
  expect(await read({})).toMatchObject({ status: "ready", model: { path: source } });
});

test("a corrupt unused part fails the whole package", async () => {
  const zip = new ZipWriter(new Uint8ArrayWriter(), { level: 0, useWebWorkers: false });
  for (const [path, text] of Object.entries(files)) await zip.add(path, new Uint8ArrayReader(encode(text)));
  const label = "Metadata/note.txt";
  const note = encode("Invented unreferenced data");
  await zip.add(label, new Uint8ArrayReader(note));
  const bytes = await zip.close();
  const start = bytes.findIndex((_, offset) => note.every((byte, index) => bytes[offset + index] === byte));
  if (start < 0) throw new Error("Missing note in fixture");
  bytes[start] = 0;
  expect(await readThreeMfPackage(new Blob([bytes]))).toEqual({ status: "damaged", at: label });
});

test("bounds the file, entry count, expanded bytes, XML tables and paths separately", async () => {
  const zip = await packed({ ...files, "Metadata/note": "a".repeat(20_000) });
  for (const limits of [
    { bytes: 1, entries: 10 },
    { bytes: 10_000, entries: 10 },
    { bytes: 100_000, entries: 5 },
  ]) {
    expect(await readThreeMfPackage(zip, limits)).toEqual({ status: "too-large", at: "" });
  }
  expect(await read({ [root]: "x".repeat(1024 * 1024 + 1) })).toEqual({ status: "too-large", at: root });
  const long = "a".repeat(1025);
  expect(await read({ [long]: "" })).toEqual({ status: "too-large", at: long });
});

test("empty folder records count against the budget and are only allowed for 3MF, never symlinks", async () => {
  const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  await zip.add("3D/", undefined, { directory: true });
  for (const [path, text] of Object.entries(files)) await zip.add(path, new Uint8ArrayReader(encode(text)));
  const file = new Blob([await zip.close()]);
  const limits = { entries: 5, bytes: 100_000 };
  expect(await readThreeMfPackage(file)).toMatchObject({ status: "ready", model: { path: source } });
  expect(await readThreeMfPackage(file, limits)).toEqual({ status: "too-large", at: "" });
  await expect(Archive.open(file, limits)).rejects.toMatchObject({ reason: "damaged", path: "3D/" });
  const bad = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  await bad.add(source, new Uint8ArrayReader(encode("outside")), { unixMode: 0o120777 });
  expect(await readThreeMfPackage(new Blob([await bad.close()]))).toEqual({ status: "unsafe", at: source });
});
