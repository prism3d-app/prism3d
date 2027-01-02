import { Archive, ArchiveError } from "@prism3d/shared/archive";
import { expandedName, type QualifiedTag, xmlReader } from "@prism3d/shared/model-xml";
import { EDITABLE_KEY } from "../import/editable-manifest";
import type { Project } from "../import/plates";
import { id } from "../import/volumes";
import { CORE } from "./plain-three-mf";
import { objectSlot } from "./source-filaments";
import type { PartSource } from "./source-parts";

export const EDITABLE_XML_BYTES = 32 * 1024 * 1024;
export const PRUSA_PAINT = "http://schemas.slic3r.org/3mf/2017/06";
const XMLNS = "http://www.w3.org/2000/xmlns/";

const paint = new Set(["paint_color", "paint_supports", "paint_seam", "paint_fuzzy_skin"]);
const prusaPaint = new Set(["mmu_segmentation", "custom_supports", "custom_seam", "fuzzy_skin"]);
const prusaVersions = new Set([
  "MmPaintingVersion",
  "FdmSupportsPaintingVersion",
  "SeamPaintingVersion",
  "FuzzySkinPaintingVersion",
]);
const metadata = new Set([
  "Title",
  "Designer",
  "Creator",
  "Author",
  "Description",
  "Copyright",
  "License",
  "LicenseTerms",
  "Rating",
  "CreationDate",
  "ModificationDate",
  "Application",
]);
const attributes: ReadonlyMap<string, readonly string[]> = new Map([
  ["model", ["unit"]],
  ["metadata", ["name"]],
  ["resources", []],
  ["build", []],
  ["object", ["id", "type", "name"]],
  ["mesh", []],
  ["vertices", []],
  ["vertex", ["x", "y", "z"]],
  ["triangles", []],
  ["triangle", ["v1", "v2", "v3"]],
  ["components", []],
  ["component", ["objectid", "transform"]],
  ["item", ["objectid", "transform", "printable"]],
]);

export type WriteLoss = { readonly source: string; readonly path: string; readonly detail: string };
type RecordLoss = (path: string, detail: string) => void;
export type Audit = { readonly block: RecordLoss; readonly omit: RecordLoss };

function paintAttribute(uri: string, local: string) {
  if (uri === "" && paint.has(local)) return local;
  if (uri === PRUSA_PAINT && prusaPaint.has(local)) return `slic3r:${local}`;
  return undefined;
}

export function savedPaintName(namespace: string, name: string) {
  return paintAttribute(namespace, name.split(":").at(-1) ?? "");
}

function versionName(key: string) {
  const prefix = `{${PRUSA_PAINT}}`;
  // expandedName joins qualified names using the same Clark notation as the reader.
  const local = key.startsWith(prefix) ? key.slice(prefix.length) : "";
  return prusaVersions.has(local) ? local : undefined;
}

export function retainedMetadata(project: Project) {
  const entries = project.source.documents.get(project.source.model)?.metadata ?? new Map<string, string>();
  return Array.from(entries).filter(([key]) => metadata.has(key));
}

export function paintVersions(project: Project) {
  const entries = project.source.documents.get(project.source.model)?.metadata ?? new Map<string, string>();
  return Array.from(entries).flatMap(([key, value]) => {
    const local = versionName(key);
    return local ? [[local, value] as const] : [];
  });
}

function sourceAttributes(tag: QualifiedTag, allowed: readonly string[], path: string, loss: RecordLoss) {
  for (const { uri, local, name } of Object.values(tag.attributes)) {
    if (uri === XMLNS || (uri === "" && allowed.includes(local))) continue;
    if (tag.local === "triangle" && paintAttribute(uri, local)) continue;
    loss(path, `${tag.local}:${name}`);
  }
}

function knownMetadata(tag: QualifiedTag, name: string) {
  if (metadata.has(name)) return true;
  const [prefix, local] = name.split(":");
  return !!prefix && !!local && tag.ns[prefix] === PRUSA_PAINT && prusaVersions.has(local);
}

function auditTag(tag: QualifiedTag, path: string, loss: RecordLoss) {
  const allowed = attributes.get(tag.local);
  if (tag.uri !== CORE || !allowed) return loss(path, tag.name);
  sourceAttributes(tag, allowed, path, loss);
  if (tag.local !== "metadata") return;
  const name = tag.attributes["name"]?.value ?? "";
  if (!knownMetadata(tag, name)) loss(path, `metadata:${name}`);
}

function layoutField(tag: QualifiedTag, parent: string) {
  const { key, value } = tag.attributes;
  if (!key || !value || Object.keys(tag.attributes).length !== 2) return false;
  if (parent === "object") return key.value === "extruder";
  return (parent === "plate" ? ["plater_id", "plater_name"] : ["object_id", "instance_id"]).includes(key.value);
}

const layoutTags: Readonly<Record<string, string>> = { "": "config", config: "plate", plate: "model_instance" };

function validLayout(tag: QualifiedTag, parent: string, project: Project) {
  if (tag.uri) return false;
  const fields = Object.keys(tag.attributes).length;
  // Only accept an extruder that the importer actually bound to a build object. No part or volume tables.
  if (parent === "config" && tag.local === "object")
    return fields === 1 && objectSlot(project, id(tag.attributes["id"]?.value)) !== undefined;
  if (tag.local === "metadata" && ["object", "plate", "model_instance"].includes(parent))
    return layoutField(tag, parent);
  return layoutTags[parent] === tag.local && fields === 0;
}

function auditLayout(path: string, bytes: Uint8Array, loss: RecordLoss, project: Project) {
  const stack: string[] = [];
  const reader = xmlReader(path, {
    open(tag, depth) {
      stack.length = depth - 1;
      const parent = stack.at(-1) ?? "";
      stack.push(tag.local);
      if (!validLayout(tag, parent, project)) loss(path, tag.name);
    },
    text(value) {
      if (value.trim()) loss(path, "additional layout text");
    },
  });
  reader.write(bytes);
  reader.end();
}

const packageParts = new Set(["[content_types].xml", "_rels/.rels", EDITABLE_KEY]);
const tablePath = "metadata/model_settings.config";
const jsonProfile = "metadata/project_settings.config";
const iniProfile = "metadata/slic3r_pe.config";
const OPC_RELATIONSHIPS = "http://schemas.openxmlformats.org/package/2006/relationships";
const MODEL_RELATION = "http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel";
const THUMBNAIL_RELATION = "http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail";

async function auditRelationships(archive: Archive, key: string, { block, omit }: Audit) {
  const bytes = await archive.read(key, 1024 * 1024);
  const reader = xmlReader(key, {
    open(tag, depth) {
      if (depth !== 2 || tag.uri !== OPC_RELATIONSHIPS) return;
      const link = tag.attributes["Type"]?.value;
      if (link === THUMBNAIL_RELATION) omit(key, "Thumbnail relationship");
      else if (link !== MODEL_RELATION) block(key, `Additional relationship: ${link ?? ""}`);
    },
  });
  reader.write(bytes);
  reader.end();
}

type Document = NonNullable<ReturnType<Project["source"]["documents"]["get"]>>;

function compound(document: Document, id: number) {
  const shape = document.objects.get(id)?.shape;
  return shape && !("points" in shape);
}

function reachableObjects(document: Document) {
  const reachable = new Set<number>();
  const pending = document.items.map(({ id }) => id);
  for (const id of pending) {
    if (reachable.has(id)) continue;
    reachable.add(id);
    const shape = document.objects.get(id)?.shape;
    if (shape && !("points" in shape)) for (const component of shape) pending.push(component.id);
  }
  return reachable;
}

function auditDefinitions(document: Document, loss: RecordLoss) {
  const reachable = reachableObjects(document);
  for (const { id, shape } of document.objects.values()) {
    if (!reachable.has(id)) loss(document.path, `Unplaced object ${id}`);
    else if (!("points" in shape) && shape.some(({ id }) => compound(document, id)))
      loss(document.path, `Nested component group ${id}`);
  }
}

async function auditModel(archive: Archive, path: string, loss: RecordLoss) {
  const names = new Set<string>();
  const reader = xmlReader(path, {
    faceTags: true,
    text() {}, // Already checked by the model reader; metadata is retained separately.
    open(tag) {
      auditTag(tag, path, loss);
      if (tag.local !== "metadata") return;
      const name = tag.attributes["name"]?.value ?? "";
      const [prefix, local] = name.split(":");
      const key = prefix && local ? expandedName(tag.ns[prefix] ?? "", local) : name;
      if (names.has(key)) loss(path, `Repeated metadata: ${name}`);
      names.add(key);
    },
  });
  await archive.scan(path, (chunk) => reader.write(chunk));
  reader.end();
}

function keptSidecar(key: string, primary: boolean) {
  return packageParts.has(key) || (primary && [jsonProfile, iniProfile].includes(key));
}

function omittedSidecar(key: string) {
  if (/^metadata\/(plate_[0-9]+|thumbnail)\.png$/.test(key)) return "Thumbnail image";
  return /^metadata\/plate_[0-9]+\.(gcode|bgcode)$/.test(key) ? "Previously sliced toolpath" : undefined;
}

function auditSidecars(project: Project, primary: boolean, { block, omit }: Audit) {
  const { model, metadata: sidecars, paths } = project.source;
  for (const [key, path] of paths) {
    if (key === model || keptSidecar(key, primary)) continue;
    const part = sidecars.get(key);
    if (key === tablePath && part && !project.editable) auditLayout(path, part.bytes, block, project);
    else {
      const detail = omittedSidecar(key);
      if (detail) omit(path, detail);
      else block(path, "package entry");
    }
  }
}

export async function auditThreeMf(source: PartSource, project: Project, audit: Audit) {
  const { model, documents, paths } = project.source;
  if (documents.size !== 1) audit.block("", "3MF Production or additional model documents");
  auditSidecars(project, source.id === 0, audit);
  const path = paths.get(model);
  if (!path) throw new ArchiveError("damaged");
  const document = documents.get(model);
  if (document && documents.size === 1) auditDefinitions(document, audit.block);
  const archive = await Archive.open(source.file, { entries: 2048, bytes: 512 * 1024 * 1024, allowFolders: true });
  const root = paths.get("_rels/.rels");
  if (root) await auditRelationships(archive, root, audit);
  await auditModel(archive, path, audit.block);
}
