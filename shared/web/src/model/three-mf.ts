import { parser, type QualifiedTag } from "sax";
import { Archive, ArchiveError, type Limits } from "../archive";

const MIB = 1024 * 1024;
// Keep the Library entry ceiling. Leave room for decoded meshes alongside their source in a worker.
const LIMITS: Limits = { bytes: 256 * MIB, entries: 2048 };
// Package tables describe paths, not geometry. Keep even an invalid table small before parsing it.
const MAX_TABLE_BYTES = MIB;
const MAX_PATH_BYTES = 1024;
const TYPES = "[content_types].xml";
const ROOT = "_rels/.rels";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006/";
const MODEL = "http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel";
const MODEL_MIME = "application/vnd.ms-package.3dmanufacturing-3dmodel+xml";

interface Part {
  readonly path: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

type ReadPackage =
  | { readonly status: "ready"; readonly model: Part; readonly parts: ReadonlyMap<string, Part> }
  | { readonly status: ArchiveError["reason"]; readonly at: string };

/** OPC names are ASCII case-insensitive. Keep the original spelling on the part itself. */
function key(path: string) {
  return path.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function checkPath(path: string, at: string) {
  if (new TextEncoder().encode(path).length > MAX_PATH_BYTES) throw new ArchiveError("too-large", at);
  if (/[\\:?#%\p{Cc}]/u.test(path) || path.split("/").some((s) => !s || s === "." || s === "..")) {
    throw new ArchiveError("unsafe", at);
  }
}

/** Resolve against the source part, never against the document URL. */
function target(value: string, folder: string, at: string) {
  const path = value.startsWith("/") ? value.slice(1) : folder + value;
  checkPath(path, at);
  return key(path);
}

function required(tag: QualifiedTag, name: string, at: string) {
  const value = tag.attributes[name]?.value;
  if (!value?.trim()) throw new ArchiveError("damaged", at);
  return value;
}

/** Both OPC tables are flat lists. Don't build a DOM, process external declarations or recover from XML errors. */
function table(part: Part, root: string, namespace: string, row: (tag: QualifiedTag) => void) {
  const { path, bytes } = part;
  const invalid = (): never => {
    throw new ArchiveError("damaged", path);
  };
  const blocked = (): never => {
    throw new ArchiveError("unsafe", path);
  };
  const xml = parser(true, { xmlns: true, strictEntities: true, maxTagDepth: 2 });
  let depth = 0;
  xml.ondoctype = xml.onsgmldeclaration = blocked;
  xml.onprocessinginstruction = ({ name }) => {
    if (name !== "xml") blocked();
  };
  xml.ontext = xml.oncdata = (text) => {
    if (text.trim()) invalid();
  };
  xml.onopentag = (tag) => {
    if (tag.uri !== PACKAGE + namespace) invalid();
    if (depth++ === 0) {
      if (tag.local !== root) invalid();
    } else row(tag);
  };
  xml.onclosetag = () => {
    depth--;
  };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    xml.write(text).close();
  } catch (error) {
    if (error instanceof ArchiveError) throw error;
    invalid();
  }
}

function checkContentTypes(part: Part, model: string) {
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  const at = part.path;
  table(part, "Types", "content-types", (tag) => {
    const contentType = required(tag, "ContentType", at);
    if (tag.local === "Default") {
      const extension = key(required(tag, "Extension", at));
      if (defaults.has(extension)) throw new ArchiveError("damaged", at);
      defaults.set(extension, contentType);
    } else if (tag.local === "Override") {
      const path = target(required(tag, "PartName", at), "", at);
      if (overrides.has(path)) throw new ArchiveError("damaged", at);
      overrides.set(path, contentType);
    } else throw new ArchiveError("damaged", at);
  });
  if ((overrides.get(model) ?? defaults.get("model")) !== MODEL_MIME) throw new ArchiveError("damaged", at);
}

/** Check every relationship, including those the editor doesn't consume. Only the package root selects the build. */
function relationships(part: Part, path: string) {
  const at = part.path;
  const folder = /^(.*\/)?_rels\/[^/]*\.rels$/.exec(path);
  if (!folder) throw new ArchiveError("damaged", at);
  const ids = new Set<string>();
  const models: string[] = [];
  table(part, "Relationships", "relationships", (tag) => {
    const id = required(tag, "Id", at);
    if (tag.local !== "Relationship" || ids.has(id)) throw new ArchiveError("damaged", at);
    ids.add(id);
    const mode = tag.attributes["TargetMode"]?.value;
    if (mode !== undefined && mode !== "Internal") throw new ArchiveError("unsafe", at);
    const name = target(required(tag, "Target", at), folder[1] ?? "", at);
    if (required(tag, "Type", at) === MODEL) models.push(name);
  });
  return models;
}

async function unpack(archive: Archive) {
  const parts = new Map<string, Part>();
  for (const path of archive.paths) {
    checkPath(path, path);
    const name = key(path);
    if (parts.has(name)) throw new ArchiveError("damaged", path);
    const isTable = name === TYPES || name.endsWith(".rels");
    const bytes = await archive.read(path, isTable ? MAX_TABLE_BYTES : undefined);
    parts.set(name, { path, bytes });
  }
  return parts;
}

function rootModel(parts: ReadonlyMap<string, Part>) {
  let model: Part | undefined;
  for (const [path, part] of parts) {
    if (!path.endsWith(".rels")) continue;
    const links = relationships(part, path);
    const [name] = links;
    if (path === ROOT && links.length === 1 && name?.endsWith(".model")) model = parts.get(name);
  }
  if (!model) throw new ArchiveError("damaged", ROOT);
  return model;
}

/** Package layer only. Geometry, metadata and toolpaths are still untrusted bytes, never executable content. */
export async function readThreeMfPackage(file: Blob, limits = LIMITS): Promise<ReadPackage> {
  try {
    const parts = await unpack(await Archive.open(file, { ...limits, allowFolders: true }));
    const types = parts.get(TYPES);
    if (!types) throw new ArchiveError("damaged", TYPES);
    const model = rootModel(parts);
    checkContentTypes(types, key(model.path));
    return { status: "ready", model, parts };
  } catch (error) {
    if (!(error instanceof ArchiveError)) throw error;
    return { status: error.reason, at: error.path };
  }
}
