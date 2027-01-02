import { isList, isRecord } from "@prism3d/shared/cad/shape";

// Test adapter only. Trace the base edge of each upright tetrahedron face
// at one synthetic layer height. Not printable G-code.
function only(rows: unknown) {
  if (!isList(rows) || rows.length !== 1) throw new Error("Expected a single entry");
  return rows[0];
}

function slot(value: unknown) {
  if (value !== 0 && value !== 1) throw new Error("Expected a two-slot index");
  return value;
}

function translation(matrix: unknown) {
  if (!isList(matrix)) throw new Error("Missing transform");
  const x = matrix[3];
  const y = matrix[7];
  if (typeof x !== "number" || typeof y !== "number") throw new Error("Missing XY");
  const expected = [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, 0];
  if (!expected.every((value, index) => value === matrix[index])) throw new Error("Expected XY translation");
  return { x, y };
}

function colors(paint: unknown) {
  if (!isList(paint)) throw new Error("Missing face colors");
  const marks = new Map<number, number>();
  for (const row of paint) {
    if (!isRecord(row) || typeof row["face"] !== "number") throw new Error("Missing face");
    marks.set(row["face"], slot(row["material"]));
  }
  return marks;
}

function placement(object: unknown, handle: string) {
  if (!isRecord(object)) throw new Error("Missing object");
  const part = only(object["parts"]);
  if (!isRecord(part) || part["kind"] !== "solid" || part["mesh"] !== handle) throw new Error("Expected shared solid");
  return { ...translation(part["transform"]), material: slot(part["material"]), paint: colors(part["paint"]) };
}

function placements(meshes: unknown, objects: unknown) {
  const descriptor = only(meshes);
  if (!isRecord(descriptor) || typeof descriptor["handle"] !== "string") throw new Error("Missing handle");
  const handle = descriptor["handle"];
  if (!isList(objects) || objects.length !== 2) throw new Error("Expected two occurrences");
  return objects.map((object) => placement(object, handle));
}

function layer(plate: unknown, mesh: unknown) {
  if (!isRecord(plate) || !(mesh instanceof ArrayBuffer) || mesh.byteLength !== 4 * 36)
    throw new Error("Expected one tetrahedron");
  const { meshes, objects, materials } = plate;
  if (!isList(materials) || materials.length !== 2) throw new Error("Expected two routes");
  const tools = materials.map(slot);
  const triangles = new DataView(mesh);
  const moves = ["G90", "M83", "G0 Z0.2"];
  for (const part of placements(meshes, objects)) moves.push(...trace(triangles, part, tools));
  return new TextEncoder().encode(`${moves.join("\n")}\n`);
}

function trace(mesh: DataView, part: ReturnType<typeof placement>, tools: readonly number[]) {
  const moves: string[] = [];
  for (let face = 0; face < 4; face++) {
    const offset = face * 36;
    if (mesh.getFloat32(offset + 32, true) === 0) continue; // Horizontal base.
    const point = (start: number) =>
      `X${part.x + mesh.getFloat32(start, true)} Y${part.y + mesh.getFloat32(start + 4, true)}`;
    const material = part.paint.get(face) ?? part.material;
    moves.push(`T${tools[material]}`, `G0 ${point(offset)}`, `G1 ${point(offset + 12)} E1`);
  }
  return moves;
}

self.addEventListener("message", async ({ data }: MessageEvent<unknown>) => {
  if (!isRecord(data) || typeof data["control"] !== "string") throw new Error("Missing SDK request");
  const request: unknown = JSON.parse(data["control"]);
  if (!isRecord(request) || request["protocol"] !== 1 || request["op"] !== "slice") throw new Error("Expected slice");
  const output = layer(request["plate"], only(data["meshes"]));
  const limit = request["maxOutputBytes"];
  if (typeof limit !== "number" || output.byteLength > limit) throw new Error("Output exceeds budget");
  const digest = await crypto.subtle.digest("SHA-256", output);
  const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const control = JSON.stringify({
    protocol: 1,
    id: request["id"],
    op: "complete",
    result: { recipe: request["recipe"], output: { bytes: output.byteLength, sha256 } },
    estimates: { grams: null, seconds: null },
  });
  self.postMessage({ control, output: output.buffer }, { transfer: [output.buffer] });
});
