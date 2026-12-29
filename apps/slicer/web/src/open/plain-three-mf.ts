import { Archive } from "@prism3d/shared/archive";
import { type QualifiedTag, xmlReader } from "@prism3d/shared/model-xml";
import type { Project } from "../import/plates";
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

function plainTag({ local, uri, attributes: fields }: QualifiedTag) {
  const allowed = attributes.get(local);
  if (uri !== CORE || !allowed) return false;
  if (local === "metadata" && !descriptiveMetadata.has(fields["name"]?.value ?? "")) return false;
  if (local === "object" && (fields["type"]?.value ?? "model") !== "model") return false;
  return Object.values(fields).every(
    (field) =>
      field.uri === XMLNS ||
      (field.uri === "" && allowed.includes(field.local)) ||
      (local === "model" && field.uri === XML && field.local === "lang"),
  );
}

/** The display parser deliberately ignores some source attributes. Audit the bounded XML before reusing its meshes. */
export async function plainThreeMf(file: Blob, { source }: Project) {
  const path = source.paths.get(source.model);
  if (!path || source.documents.size !== 1) return false;
  for (const name of source.paths.keys()) {
    if (name === source.model || name === "[content_types].xml" || name === "_rels/.rels") continue;
    if (!/^metadata\/thumbnail\.(png|jpe?g)$/.test(name)) return false;
  }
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
