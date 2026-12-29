import { writeArchive } from "@prism3d/shared/archive";
import { hasArea } from "@prism3d/shared/stl";
import type { PlacedPart } from "@prism3d/shared/three-mf";
import type { Plate } from "../import/layout";
import type { Project } from "../import/plates";
import type { Point } from "../import/settings";
import { CORE, plainThreeMf } from "./plain-three-mf";
import { PREPARED_3MF_BYTES, type PreparedPlate } from "./prepared-plate";

// Match Orca's prepared 3MF input adapter: exactly three ZIP entries and plain core mesh XML.
const PATH = "3D/3dmodel.model";
const TYPES = `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`;
const RELS = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/${PATH}"/></Relationships>`;
const COORDINATE_MM = 10_000;
const SMALLEST_NONZERO_MM = 1e-12;
const MAX_MODEL_NODES = 250_000;

function coordinate(value: number) {
  const magnitude = Math.abs(value);
  return value === 0 || (magnitude >= SMALLEST_NONZERO_MM && magnitude <= COORDINATE_MM);
}

function placedPoints({ mesh, matrix }: PlacedPart, offset: Point) {
  // Unreferenced vertices are not geometry on the plate. Remap the rest to a dense, indexed mesh.
  const indices = new Uint32Array(mesh.points.length / 3);
  for (const vertex of mesh.triangles) indices[vertex] = 1;
  const points = new Float32Array(mesh.points.length);
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, h = 0, i = 0, u = 0, v = 0, w = 0] = matrix;
  const left = u - offset[0];
  const front = v - offset[1];
  let used = 0;
  for (let vertex = 0; vertex < indices.length; vertex++) {
    if (!indices[vertex]) continue;
    const at = vertex * 3;
    const x = mesh.points[at] ?? 0;
    const y = mesh.points[at + 1] ?? 0;
    const z = mesh.points[at + 2] ?? 0;
    const px = Math.fround(x * a + y * d + z * g + left);
    const py = Math.fround(x * b + y * e + z * h + front);
    const pz = Math.fround(x * c + y * f + z * i + w);
    if (!coordinate(px) || !coordinate(py) || !coordinate(pz) || pz < 0) return undefined;
    points[used * 3] = px;
    points[used * 3 + 1] = py;
    points[used * 3 + 2] = pz;
    indices[vertex] = ++used;
  }
  return { points: points.subarray(0, used * 3), indices };
}

function facesXml(part: PlacedPart, { points, indices }: NonNullable<ReturnType<typeof placedPoints>>, xml: string[]) {
  const corners = new Float32Array(9);
  let seated = false;
  const { triangles } = part.mesh;
  const index = (at: number) => (indices[triangles[at] ?? 0] ?? 0) - 1;
  for (let i = 0; i < triangles.length; i += 3) {
    const a = index(i);
    const b = index(i + (part.mirrored ? 2 : 1));
    const c = index(i + (part.mirrored ? 1 : 2));
    for (const [j, vertex] of [a, b, c].entries()) {
      const at = vertex * 3;
      corners.set(points.subarray(at, at + 3), j * 3);
      seated ||= points[at + 2] === 0;
    }
    if (!hasArea(corners, 0)) return false;
    xml.push(`<triangle v1="${a}" v2="${b}" v3="${c}"/>`);
  }
  // Orca would silently lower an elevated object. A seated unreferenced vertex doesn't count.
  return seated;
}

function meshXml(part: PlacedPart, offset: Point, id: number) {
  const placed = placedPoints(part, offset);
  if (!placed) return undefined;
  const { points } = placed;
  const xml = [`<object id="${id}" type="model"><mesh><vertices>`];
  for (let i = 0; i < points.length; i += 3) {
    xml.push(`<vertex x="${points[i]}" y="${points[i + 1]}" z="${points[i + 2]}"/>`);
  }
  xml.push("</vertices><triangles>");
  if (!facesXml(part, placed, xml)) return undefined;
  xml.push("</triangles></mesh></object>");
  return xml.join("");
}

function selection(plate: Plate) {
  const selected: PlacedPart[] = [];
  let nodes = 4; // The document, model, resources and build.
  for (const item of plate.items) {
    if (!item.printable) continue;
    const [part] = item.parts;
    // Multiple leaf meshes under one build item can have shared print semantics. Don't split them.
    if (!part || item.parts.length !== 1) return "unsupported";
    if (part.mesh.skippedFaces.length) return "unsupported";
    nodes += 5 + (part.mesh.points.length + part.mesh.triangles.length) / 3;
    if (nodes > MAX_MODEL_NODES) return "too-large";
    selected.push(part);
  }
  return selected;
}

async function writePlate(parts: readonly PlacedPart[], origin: Point): Promise<PreparedPlate> {
  const root = `<model xmlns="${CORE}" unit="millimeter"><resources>`;
  const beginBuild = "</resources><build>";
  const end = "</build></model>";
  const resources = [root];
  const build = [beginBuild];
  let bytes = root.length + beginBuild.length + end.length;
  for (const [i, part] of parts.entries()) {
    const id = i + 1;
    const mesh = meshXml(part, origin, id);
    if (!mesh) return { status: "unsupported" };
    const item = `<item objectid="${id}"/>`;
    bytes += mesh.length + item.length; // Every generated character is ASCII.
    if (bytes > PREPARED_3MF_BYTES) return { status: "too-large" };
    resources.push(mesh);
    build.push(item);
  }
  const encoder = new TextEncoder();
  const file = await writeArchive(
    new Map([
      ["[Content_Types].xml", encoder.encode(TYPES)],
      ["_rels/.rels", encoder.encode(RELS)],
      [PATH, encoder.encode(`${resources.join("")}${build.join("")}${end}`)],
    ]),
  );
  if (file.size > PREPARED_3MF_BYTES) return { status: "too-large" };
  return { status: "ready", encoding: "three_mf", file: file.slice(0, file.size, "model/3mf") };
}

export async function prepareThreeMf(project: Project, file: Blob, number: number): Promise<PreparedPlate> {
  const plate = project.plates.find((plate) => plate.number === number);
  if (!plate) return { status: "unavailable" };
  if (!plate.origin) return { status: "unsupported" };
  const selected = selection(plate);
  if (typeof selected === "string") return { status: selected };
  if (!selected.length) return { status: "unavailable" };
  if (!(await plainThreeMf(file, project))) return { status: "unsupported" };
  return writePlate(selected, plate.origin);
}
