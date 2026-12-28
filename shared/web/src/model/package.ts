import type { QualifiedTag } from "sax";
import { Archive, ArchiveError, type Limits } from "../archive";
import { xmlReader } from "./xml";

const MIB = 1024 * 1024;
// Match Library's expanded size and entry ceilings. Models and unused attachments never need a full buffer.
const LIMITS: Limits = { bytes: 512 * MIB, entries: 2048 };
// Keep the raw settings and other small sidecars for the editor, separately from the model budget.
const MAX_METADATA_BYTES = 16 * MIB;
// Package tables describe paths, not geometry. Keep even an invalid table small before parsing it.
const MAX_TABLE_BYTES = MIB;
// The per-table ceiling alone would allow every single ZIP entry to retain a megabyte of references.
const MAX_TABLES_BYTES = 8 * MIB;
const MAX_PATH_BYTES = 1024;
const TYPES = "[content_types].xml";
const ROOT = "_rels/.rels";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006/";
const MODEL = "http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel";
const MODEL_MIME = "application/vnd.ms-package.3dmanufacturing-3dmodel+xml";

export interface Part {
  readonly path: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

export interface Package {
  readonly model: string;
  readonly paths: ReadonlyMap<string, string>;
  readonly metadata: ReadonlyMap<string, Part>;
  readonly references: ReadonlyMap<string, ReadonlySet<string>>;
}

/** OPC names are ASCII case-insensitive. Keep the original spelling on the part itself. */
function key(path: string) {
  return path.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function checkPath(path: string, at: string) {
  if (new TextEncoder().encode(path).length > MAX_PATH_BYTES) throw new ArchiveError("too-large", at);
  if (/[\\:\p{Cc}]|%[\da-f]{2}/iu.test(path) || path.split("/").some((s) => !s || s === "." || s === "..")) {
    throw new ArchiveError("unsafe", at);
  }
}

/** Resolve against the source part, never against the document URL. */
export function target(value: string, folder: string, at: string) {
  // A ZIP name is literal; a relationship is a URI. Decode escapes exactly once. Never turn an encoded
  // slash into another segment or allow a second spelling of an already escaped name in the ZIP.
  if (/[?#]|%2f/i.test(value)) throw new ArchiveError("unsafe", at);
  let decoded: string;
  try {
    decoded = decodeURIComponent(value.replace(/%(?![\da-f]{2})/gi, "%25"));
  } catch {
    throw new ArchiveError("unsafe", at);
  }
  const path = decoded.startsWith("/") ? decoded.slice(1) : folder + decoded;
  checkPath(path, at);
  return key(path);
}

export function required(tag: QualifiedTag, name: string, at: string) {
  const value = tag.attributes[name]?.value;
  if (!value?.trim()) throw new ArchiveError("damaged", at);
  return value;
}

/** Both OPC tables are flat lists. Don't build a DOM, process external declarations or recover from XML errors. */
function table(part: Part, root: string, namespace: string, row: (tag: QualifiedTag) => void) {
  const { path, bytes } = part;
  const reader = xmlReader(path, {
    open(tag, depth) {
      if (tag.uri !== PACKAGE + namespace || depth > 2) throw new ArchiveError("damaged", path);
      if (depth === 1 && tag.local !== root) throw new ArchiveError("damaged", path);
      if (depth === 2) row(tag);
    },
  });
  reader.write(bytes);
  reader.end();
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
  const folder = /^(.*\/)?_rels\/([^/]*)\.rels$/.exec(path);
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
  return { source: (folder[1] ?? "") + folder[2], models };
}

function partPaths(archive: Archive) {
  const paths = new Map<string, string>();
  for (const path of archive.paths) {
    checkPath(path, path);
    const name = key(path);
    if (paths.has(name)) throw new ArchiveError("damaged", path);
    paths.set(name, path);
  }
  return paths;
}

async function tables(paths: ReadonlyMap<string, string>, archive: Archive) {
  const types = paths.get(TYPES);
  if (!types) throw new ArchiveError("damaged", TYPES);
  const references = new Map<string, ReadonlySet<string>>();
  let left = MAX_TABLES_BYTES;
  let model: string | undefined;
  for (const [name, path] of paths) {
    if (!name.endsWith(".rels")) continue;
    const bytes = await archive.read(path, Math.min(MAX_TABLE_BYTES, left));
    left -= bytes.length;
    const { models, source } = relationships({ path, bytes }, name);
    if (name === ROOT && models.length === 1) model = models[0];
    references.set(source, new Set(models));
  }
  if (!model?.endsWith(".model") || !paths.has(model)) throw new ArchiveError("damaged", ROOT);
  checkContentTypes({ path: types, bytes: await archive.read(types, MAX_TABLE_BYTES) }, model);
  return { model, references };
}

/** Verify each entry once. Models stream through the decoder; ignored attachments still pass through the CRC check. */
export async function readPackage(
  file: Blob,
  decode: (archive: Archive, name: string, path: string) => Promise<void>,
  limits = LIMITS,
): Promise<Package> {
  const archive = await Archive.open(file, { ...limits, allowFolders: true });
  const paths = partPaths(archive);
  const checked = await tables(paths, archive);
  const metadata = new Map<string, Part>();
  let left = MAX_METADATA_BYTES;
  for (const [name, path] of paths) {
    if (name === TYPES || name.endsWith(".rels")) continue;
    if (name.endsWith(".model")) await decode(archive, name, path);
    else if (/\.(config|json|xml|txt)$/.test(name)) {
      const bytes = await archive.read(path, left);
      left -= bytes.length;
      metadata.set(name, { path, bytes });
    } else await archive.scan(path, () => {});
  }
  return { ...checked, paths, metadata };
}
