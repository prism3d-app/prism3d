// #1161's alternating 29/30 mm radii, 112 sides, 3 × 3 plate. One binary
// STL with disconnected closed shells, not nine editable 3MF instances.
export function knurls(height: number, copies = 9) {
  const sides = 112;
  const triangles = copies * sides * 4;
  const buffer = Buffer.alloc(84 + triangles * 50);
  buffer.writeUInt32LE(triangles, 80);
  let at = 96;
  function face(...points: number[][]) {
    for (const [i, value] of points.flat().entries()) buffer.writeFloatLE(value, at + i * 4);
    at += 50;
  }
  for (let copy = 0; copy < copies; copy++) {
    const x = 50 + (copy % 3) * 75;
    const y = 50 + Math.floor(copy / 3) * 75;
    const edge = (i: number, z: number) => {
      const angle = ((i % sides) * Math.PI * 2) / sides;
      const r = 29 + (i % 2);
      return [x + r * Math.cos(angle), y + r * Math.sin(angle), z];
    };
    for (let i = 0; i < sides; i++) {
      const a = edge(i, 0);
      const b = edge(i + 1, 0);
      const c = edge(i + 1, height);
      const d = edge(i, height);
      face([x, y, 0], b, a);
      face(a, b, c);
      face(a, c, d);
      face([x, y, height], d, c);
    }
  }
  return { name: "Knurls.stl", mimeType: "model/stl", buffer };
}
