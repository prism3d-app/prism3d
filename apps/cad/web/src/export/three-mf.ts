import { writeArchive } from "@prism3d/shared/archive";
import type { Mesh } from "@prism3d/shared/cad/result";

export type ThreeMfUnit = "millimeter" | "inch";

export interface ThreeMfBody {
  readonly name: string;
  readonly mesh: Mesh;
}

const CORE = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02";
const MODEL = "3D/3dmodel.model";
const TYPES = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`;
const RELATIONSHIPS = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rel0" Target="/${MODEL}" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`;

const escapes: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
// XML 1.0 has no way to write most control characters, even escaped.
const text = (value: string) =>
  value
    .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
    .replace(/[&<>"]/g, (c) => escapes[c] ?? c);

/** A float32 is exact in nine significant digits. */
const number = (value: number) => String(Number(value.toPrecision(9)));

function object({ name, mesh: { points, triangles } }: ThreeMfBody, id: number) {
  const parts = [`<object id="${id}" type="model" name="${text(name)}"><mesh><vertices>`];
  for (let at = 0; at < points.length; at += 3) {
    const [x = 0, y = 0, z = 0] = points.subarray(at, at + 3);
    parts.push(`<vertex x="${number(x)}" y="${number(y)}" z="${number(z)}"/>`);
  }
  parts.push("</vertices><triangles>");
  for (let at = 0; at < triangles.length; at += 3) {
    parts.push(`<triangle v1="${triangles[at]}" v2="${triangles[at + 1]}" v3="${triangles[at + 2]}"/>`);
  }
  parts.push("</triangles></mesh></object>");
  return parts.join("");
}

/**
 * A 3MF package with one object for each body, placed where it is in the design. `metadata` uses the names the 3MF
 * core specification defines, such as `Title`.
 */
export async function writeThreeMf(
  bodies: readonly ThreeMfBody[],
  unit: ThreeMfUnit,
  metadata: ReadonlyMap<string, string> = new Map(),
) {
  const notes = [...metadata].map(([name, value]) => `<metadata name="${text(name)}">${text(value)}</metadata>`);
  const objects = bodies.map((body, index) => object(body, index + 1));
  const items = bodies.map((_, index) => `<item objectid="${index + 1}"/>`);
  const model = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="${unit}" xml:lang="en-US" xmlns="${CORE}">${notes.join("")}<resources>${objects.join("")}</resources><build>${items.join("")}</build></model>`;
  const encode = (value: string) => new TextEncoder().encode(value);
  const files = new Map([
    ["[Content_Types].xml", encode(TYPES)],
    ["_rels/.rels", encode(RELATIONSHIPS)],
    [MODEL, encode(model)],
  ]);
  const archive = await writeArchive(files);
  return new Blob([archive], { type: "model/3mf" });
}
