import { readPlates } from "../../../../apps/slicer/web/src/import/plates";
import { closed } from "../../../../apps/slicer/web/src/open/closed";
import { prepareThreeMf } from "../../../../apps/slicer/web/src/open/prepare-three-mf";
import { Archive } from "../../../../shared/web/src/archive";
import { readStl } from "../../../../shared/web/src/model/stl";
import { readThreeMf } from "../../../../shared/web/src/model/three-mf";
import { MAX_TRIANGLES, validMesh } from "./limits";

// One small, closed part, seated on the stock bed. No paint, settings or sidecars.
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_EXPANDED_BYTES = 4 * MAX_FILE_BYTES;

async function binaryStl(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const mesh = readStl(bytes, MAX_TRIANGLES);
  if (mesh.status !== "ready" || mesh.skipped || mesh.hasAttributes) return;
  if (bytes.length !== 84 + (mesh.points.length / 9) * 50 || bytes.subarray(0, 80).some(Boolean)) return;
  return mesh.points;
}

async function preparedProject(file: File) {
  const archive = await Archive.open(file, { entries: 3, bytes: MAX_EXPANDED_BYTES });
  if (!archive.has("[Content_Types].xml") || !archive.has("_rels/.rels") || !archive.has("3D/3dmodel.model")) return;
  const project = await readPlates(file);
  if (project.status !== "ready" || project.warnings.length || project.source.items.length !== 1) return;
  const prepared = await prepareThreeMf(project, file, 1);
  if (prepared.status !== "ready") return;
  return expandedMesh(prepared.file);
}

async function expandedMesh(file: Blob) {
  // The app's preparation audits the XML and bakes the plate transform and winding.
  // Expand only that new geometry, not the original ZIP, into Orca's triangle soup.
  const model = await readThreeMf(file, {
    entries: 3,
    bytes: MAX_EXPANDED_BYTES,
    build: { triangles: MAX_TRIANGLES, instances: 1 },
  });
  if (model.status !== "ready") return;
  const mesh = model.items[0]?.parts[0]?.mesh;
  if (!mesh || mesh.skippedFaces.length) return;
  const points = new Float32Array(mesh.triangles.length * 3);
  for (const [i, vertex] of mesh.triangles.entries()) {
    points.set(mesh.points.subarray(vertex * 3, vertex * 3 + 3), i * 3);
  }
  return points;
}

function seated(points: Float32Array) {
  const heights = points.filter((_, i) => i % 3 === 2);
  return heights.includes(0) && heights.every((z) => z >= 0 && z <= 270.05);
}

export async function checkedMesh(file: File) {
  if (!file.size || file.size > MAX_FILE_BYTES) return;
  try {
    const name = file.name.toLowerCase();
    const points = await (name.endsWith(".stl") ? binaryStl(file) : name.endsWith(".3mf") && preparedProject(file));
    if (!validMesh(points) || !seated(points)) return;
    const triangles = Uint32Array.from({ length: points.length / 3 }, (_, i) => i);
    if (!closed({ points, triangles })) return;
    return points;
  } catch {
    // Damaged archives and extra parts (including project hooks) fail before engine startup.
    return;
  }
}
