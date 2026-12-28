import { readSavedBodies } from "@prism3d/shared/cad";
import { readStl } from "@prism3d/shared/stl";
import { readPlates } from "../import/plates";

// Enough for two million binary facets or a typical ASCII export of the same model.
// ASCII also needs the decoded text and the output array in memory at the same time.
const STL_BYTES = 256 * 1024 * 1024;
const STL_TRIANGLES = 2_000_000;

async function stl(file: Blob) {
  if (file.size > STL_BYTES) return { status: "too-large", limit: "file", at: "" } as const;
  const mesh = readStl(new Uint8Array(await file.arrayBuffer()), STL_TRIANGLES);
  if (mesh.status !== "ready") return mesh;
  const warnings = [];
  if (mesh.hasAttributes) warnings.push({ kind: "stl-attributes" } as const);
  if (mesh.skipped) warnings.push({ kind: "collapsed", count: mesh.skipped } as const);
  return { status: "ready", model: { format: "stl", mesh, warnings } } as const;
}

/** Read once inside the worker. Geometry and raw settings never leave it during opening. */
export async function readModel(name: string, file: Blob) {
  const extension = name.slice(name.lastIndexOf(".")).toLowerCase();
  if (extension === ".stl") return stl(file);
  if (extension === ".cad") {
    const result = await readSavedBodies(file);
    if (result.status !== "ready") return result;
    return { status: "ready", model: { format: "cad", bodies: result.bodies, warnings: [] } } as const;
  }
  if (extension === ".3mf") {
    const project = await readPlates(file);
    if (project.status !== "ready") return project;
    return { status: "ready", model: { format: "3mf", project, warnings: project.warnings } } as const;
  }
  return { status: "unsupported" } as const;
}

type Read = Awaited<ReturnType<typeof readModel>>;
export type Model = Extract<Read, { status: "ready" }>["model"];
export type Refused = Exclude<Read, { status: "ready" }>;
