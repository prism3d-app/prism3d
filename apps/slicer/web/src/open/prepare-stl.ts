import { PREPARED_STL_BYTES, type PreparedPlate } from "./prepared-plate";
import type { Model } from "./read-model";

const HEADER_BYTES = 84;
const FACET_BYTES = 50;

export async function hasMaterialHeader(file: Blob) {
  if (file.size < HEADER_BYTES) return false;
  const bytes = await file.slice(0, HEADER_BYTES).arrayBuffer();
  // Use the same binary/ASCII distinction as readStl, including binary files with a trailer.
  if (HEADER_BYTES + new DataView(bytes).getUint32(80, true) * FACET_BYTES > file.size) return false;
  // Magics lets even facets with a zero attribute word inherit a supplied header color.
  return /COLOR=|MATERIAL=/i.test(new TextDecoder().decode(bytes.slice(0, 80)));
}

function writeFacet(output: DataView, at: number, points: Float32Array, i: number) {
  const x = points[i] ?? 0;
  const y = points[i + 1] ?? 0;
  const z = points[i + 2] ?? 0;
  const ax = (points[i + 3] ?? 0) - x;
  const ay = (points[i + 4] ?? 0) - y;
  const az = (points[i + 5] ?? 0) - z;
  const bx = (points[i + 6] ?? 0) - x;
  const by = (points[i + 7] ?? 0) - y;
  const bz = (points[i + 8] ?? 0) - z;
  const nx = ay * bz - az * by;
  const ny = az * bx - ax * bz;
  const nz = ax * by - ay * bx;
  // The reader already discarded collapsed facets, so the winding gives a usable normal.
  const length = Math.hypot(nx, ny, nz);
  output.setFloat32(at, nx / length, true);
  output.setFloat32(at + 4, ny / length, true);
  output.setFloat32(at + 8, nz / length, true);
  for (let j = 0; j < 9; j++) output.setFloat32(at + 12 + 4 * j, points[i + j] ?? 0, true);
}

export async function prepareStl(model: Extract<Model, { format: "stl" }>, file: Blob): Promise<PreparedPlate> {
  const { points, hasAttributes } = model.mesh;
  const count = points.length / 9;
  const size = HEADER_BYTES + count * FACET_BYTES;
  if (size > PREPARED_STL_BYTES) return { status: "too-large" };
  if (hasAttributes || (await hasMaterialHeader(file))) return { status: "unsupported" };

  // Never reuse the source header, normals, attribute words, trailer, or ASCII solid names.
  const bytes = new ArrayBuffer(size);
  const output = new DataView(bytes);
  output.setUint32(80, count, true);
  for (let i = 0; i < count; i++) writeFacet(output, HEADER_BYTES + i * FACET_BYTES, points, i * 9);
  return { status: "ready", encoding: "stl", file: new Blob([bytes], { type: "model/stl" }) };
}
