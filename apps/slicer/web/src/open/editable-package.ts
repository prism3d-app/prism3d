import { ArchiveError, writeArchive } from "@prism3d/shared/archive";
import type { Geometry, Transform } from "@prism3d/shared/viewport";
import type { FaceValues } from "../../../../../shared/web/src/model/attributes";
import { EDITABLE_METADATA_BYTES, EDITABLE_PATH, type EditableManifest } from "../import/editable-manifest";
import { EDITABLE_XML_BYTES, PRUSA_PAINT, savedPaintName } from "./editable-audit";
import { CORE } from "./plain-three-mf";

const PATH = "3D/3dmodel.model";
const TYPES = `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/><Default Extension="json" ContentType="application/json"/><Default Extension="config" ContentType="text/plain"/></Types>`;
const RELS = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/${PATH}"/></Relationships>`;
const MESH_LIMIT = 250_000;
const OBJECT_LIMIT = 10_000;
const INSTANCE_LIMIT = 20_000;
const text = new TextEncoder();

export function escaped(value: string) {
  return value.replace(/[&<>"'\t\r\n]/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&apos;";
      case "\t":
        return "&#9;";
      case "\r":
        return "&#13;";
      default:
        return "&#10;";
    }
  });
}

type Mesh = Geometry & { readonly attributes?: ReadonlyMap<string, FaceValues> };
export type Leaf = { readonly mesh: Mesh; readonly at: Transform; readonly name?: string | null };
type Entry = { readonly id: number; readonly printable: boolean };

function xmlBudget() {
  let remaining = EDITABLE_XML_BYTES;
  const pieces: string[] = [];
  return {
    add(chunk: string) {
      remaining -= chunk.length;
      if (remaining < 0) throw new ArchiveError("too-large", PATH);
      pieces.push(chunk);
    },
    bytes() {
      const bytes = text.encode(pieces.join(""));
      if (bytes.length > EDITABLE_XML_BYTES) throw new ArchiveError("too-large", PATH);
      return bytes;
    },
  };
}

function paintColumns(mesh: Mesh) {
  return Array.from(mesh.attributes?.values() ?? [], (column) => {
    const name = savedPaintName(column.namespace, column.name);
    if (!name) throw new ArchiveError("damaged", PATH);
    const cells = column[Symbol.iterator]();
    return { name, cells, next: cells.next() };
  });
}

function faceAttributes(columns: ReturnType<typeof paintColumns>, face: number) {
  let result = "";
  for (const column of columns) {
    if (column.next.done || column.next.value[0] !== face) continue;
    result += ` ${column.name}="${escaped(column.next.value[1])}"`;
    column.next = column.cells.next();
  }
  return result;
}

function nameAttribute(name: string | null | undefined) {
  return name === null || name === undefined ? "" : ` name="${escaped(name)}"`;
}

function writeMesh(xml: ReturnType<typeof xmlBudget>, mesh: Mesh, id: number, name: string | null | undefined) {
  const { points, triangles } = mesh;
  xml.add(`<object id="${id}" type="model"${nameAttribute(name)}><mesh><vertices>`);
  for (let i = 0; i < points.length; i += 3) {
    xml.add(`<vertex x="${points[i]}" y="${points[i + 1]}" z="${points[i + 2]}"/>`);
  }
  xml.add("</vertices><triangles>");
  const columns = paintColumns(mesh);
  const end = triangles?.length ?? points.length / 3;
  for (let i = 0; i < end; i += 3) {
    xml.add(
      `<triangle v1="${triangles?.[i] ?? i}" v2="${triangles?.[i + 1] ?? i + 1}" v3="${triangles?.[i + 2] ?? i + 2}"${faceAttributes(columns, i / 3)}/>`,
    );
  }
  xml.add("</triangles></mesh></object>");
}

/** Write real Core meshes with affine instances, not edited vertex copies or engine payloads. */
export class EditablePackage {
  readonly #xml = xmlBudget();
  readonly #meshes = new Map<Geometry, number>();
  readonly #items: Entry[] = [];
  #id = 0;
  #points = MESH_LIMIT;
  #triangles = MESH_LIMIT;
  #instances = INSTANCE_LIMIT;

  constructor(metadata: readonly (readonly [string, string])[]) {
    this.#xml.add(`<model xmlns="${CORE}" xmlns:slic3r="${PRUSA_PAINT}" unit="millimeter">`);
    for (const [key, value] of metadata) this.#xml.add(`<metadata name="${escaped(key)}">${escaped(value)}</metadata>`);
    this.#xml.add("<resources>");
  }

  #nextId() {
    if (++this.#id > OBJECT_LIMIT) throw new ArchiveError("too-large", PATH);
    return this.#id;
  }

  #mesh(mesh: Mesh, name: string | null | undefined) {
    const found = this.#meshes.get(mesh);
    if (found !== undefined) return found;
    this.#points -= mesh.points.length / 3;
    this.#triangles -= (mesh.triangles?.length ?? mesh.points.length / 3) / 3;
    if (this.#points < 0 || this.#triangles < 0) throw new ArchiveError("too-large", PATH);
    const id = this.#nextId();
    this.#meshes.set(mesh, id);
    writeMesh(this.#xml, mesh, id, name);
    return id;
  }

  add(name: string | null, printable: boolean, leaves: readonly Leaf[]) {
    this.#instances -= 1 + leaves.length;
    if (this.#instances < 0) throw new ArchiveError("too-large", PATH);
    const components = leaves.map(
      ({ mesh, at, name }) => `<component objectid="${this.#mesh(mesh, name)}" transform="${at.flat().join(" ")}"/>`,
    );
    const id = this.#nextId();
    const label = nameAttribute(name);
    this.#xml.add(`<object id="${id}" type="model"${label}><components>${components.join("")}</components></object>`);
    return { item: this.#items.push({ id, printable }) - 1, object: id };
  }

  async finish(
    manifest: EditableManifest,
    settings?: { readonly path: string; readonly bytes: Uint8Array<ArrayBuffer> },
  ) {
    const sidecar = text.encode(JSON.stringify(manifest));
    if (sidecar.length > EDITABLE_METADATA_BYTES) throw new ArchiveError("too-large", EDITABLE_PATH);
    this.#xml.add("</resources><build>");
    for (const { id, printable } of this.#items) {
      this.#xml.add(`<item objectid="${id}" printable="${printable ? "1" : "0"}"/>`);
    }
    this.#xml.add("</build></model>");
    const parts = new Map([
      ["[Content_Types].xml", text.encode(TYPES)],
      ["_rels/.rels", text.encode(RELS)],
      [PATH, this.#xml.bytes()],
      [EDITABLE_PATH, sidecar],
    ]);
    if (settings) {
      if (settings.bytes.length + sidecar.length > 16 * 1024 * 1024) throw new ArchiveError("too-large", settings.path);
      parts.set(settings.path, settings.bytes);
    }
    const zip = await writeArchive(parts);
    return zip.slice(0, zip.size, "model/3mf");
  }
}
