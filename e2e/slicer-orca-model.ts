import { strToU8, zipSync } from "fflate";

// Closed 10 × 8 × 3 mm cuboid with one known placement on the textured PEI bed.
const vertices = [0, 3].flatMap((z) => [
  [33, 27, z],
  [43, 27, z],
  [43, 35, z],
  [33, 35, z],
]);
const faces = [
  [0, 3, 2, 1],
  [4, 5, 6, 7],
  [0, 1, 5, 4],
  [1, 2, 6, 5],
  [2, 3, 7, 6],
  [3, 0, 4, 7],
] as const;
const triangles = faces.flatMap(([a, b, c, d]) => [
  [a, b, c],
  [a, c, d],
]);

function stl() {
  const bytes = Buffer.alloc(84 + triangles.length * 50);
  bytes.writeUInt32LE(triangles.length, 80);
  for (const [index, triangle] of triangles.entries()) {
    const points = triangle.flatMap((vertex) => vertices[vertex] ?? []);
    for (const [coordinate, value] of points.entries()) bytes.writeFloatLE(value, 96 + index * 50 + coordinate * 4);
  }
  return bytes;
}

function threeMf() {
  const model = `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" unit="millimeter">
    <resources><object id="1" type="model"><mesh><vertices>
    ${vertices.map(([x, y, z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join("")}
    </vertices><triangles>
    ${triangles.map(([a, b, c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`).join("")}
    </triangles></mesh></object></resources><build><item objectid="1"/></build>
    </model>`;
  return Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`),
      "_rels/.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/3dmodel.model"/></Relationships>`),
      "3D/3dmodel.model": strToU8(model),
    }),
  );
}

export function stockOrcaModels() {
  return [
    { name: "Block.stl", mimeType: "model/stl", buffer: stl() },
    { name: "Block.3mf", mimeType: "model/3mf", buffer: threeMf() },
  ];
}
