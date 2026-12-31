import { Archive } from "@prism3d/shared/archive";
import { type QualifiedTag, xmlReader } from "@prism3d/shared/model-xml";
import { EDITABLE_KEY } from "../import/editable-manifest";
import type { Project } from "../import/plates";
import { bedPath, membersPath, plainPlateLayout } from "./plain-plate-layout";
import { PREPARED_3MF_BYTES } from "./prepared-plate";

export const CORE = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02";
const XML = "http://www.w3.org/XML/1998/namespace";
const XMLNS = "http://www.w3.org/2000/xmlns/";

const attributes: ReadonlyMap<string, readonly string[]> = new Map([
  ["model", ["unit"]],
  ["metadata", ["name"]],
  ["resources", []],
  ["object", ["id", "type", "name", "partnumber"]],
  ["mesh", []],
  ["vertices", []],
  ["vertex", ["x", "y", "z"]],
  ["triangles", []],
  ["triangle", ["v1", "v2", "v3"]],
  ["components", []],
  ["component", ["objectid", "transform"]],
  ["build", []],
  ["item", ["objectid", "transform", "printable", "partnumber"]],
]);
const descriptiveMetadata = new Set([
  "Title",
  "Designer",
  "Description",
  "Copyright",
  "LicenseTerms",
  "Rating",
  "CreationDate",
  "ModificationDate",
  "Application",
]);

function plainAttributes(tag: QualifiedTag, allowed: readonly string[]) {
  return Object.values(tag.attributes).every(({ uri, local }) => {
    if (uri === XMLNS) return true;
    if (uri === XML) return tag.local === "model" && local === "lang";
    return uri === "" && allowed.includes(local);
  });
}

function plainTag(tag: QualifiedTag) {
  const allowed = attributes.get(tag.local);
  if (tag.uri !== CORE || !allowed || !plainAttributes(tag, allowed)) return false;
  if (tag.local === "metadata") return descriptiveMetadata.has(tag.attributes["name"]?.value ?? "");
  if (tag.local === "object") return (tag.attributes["type"]?.value ?? "model") === "model";
  return true;
}

const packagingParts = new Set(["[content_types].xml", "_rels/.rels"]);
const layoutParts = [membersPath, bedPath];

function geometryParts(project: Project) {
  const { paths, model } = project.source;
  if (layoutParts.some((name) => paths.has(name)) && !plainPlateLayout(project)) return false;
  return [...paths.keys()].every(
    (name) =>
      name === model ||
      packagingParts.has(name) ||
      (name === EDITABLE_KEY && project.editable !== undefined) ||
      layoutParts.includes(name) ||
      /^metadata\/thumbnail\.(png|jpe?g)$/.test(name),
  );
}

/** The display parser deliberately ignores some source attributes. Audit the bounded XML before reusing its meshes. */
export async function plainThreeMf(file: Blob, project: Project) {
  const { source } = project;
  const path = source.paths.get(source.model);
  if (!path || source.documents.size !== 1 || !geometryParts(project)) return false;
  const archive = await Archive.open(file, { entries: 16, bytes: 2 * PREPARED_3MF_BYTES, allowFolders: true });
  const bytes = await archive.read(path, PREPARED_3MF_BYTES);
  let plain = true;
  const reader = xmlReader(path, {
    faceTags: true,
    open(tag) {
      plain &&= plainTag(tag);
    },
    text() {
      // The model reader already checked text outside metadata. None is forwarded.
    },
  });
  reader.write(bytes);
  reader.end();
  return plain;
}
