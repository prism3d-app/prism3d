import { unreadable } from "@prism3d/shared/archive";
import { readSavedBodies } from "@prism3d/shared/cad";
import { readStl } from "@prism3d/shared/stl";
import { readPlates } from "../import/plates";
import { fileExtension } from "./kinds";
import { stepNotices } from "./step-notices";

// Two million binary facets fit. ASCII often hits the byte limit sooner: the worker needs room
// for the decoded text and output array alongside the original bytes.
const STL_BYTES = 256 * 1024 * 1024;
const STL_TRIANGLES = 2_000_000;

async function stl(file: Blob) {
  if (file.size > STL_BYTES) return { status: "too-large", limit: "file", at: "" } as const;
  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
  } catch (error) {
    if (unreadable(error)) return { status: "unreadable", at: "" } as const;
    throw error;
  }
  const mesh = readStl(new Uint8Array(bytes), STL_TRIANGLES);
  if (mesh.status !== "ready") return mesh;
  const warnings = [];
  if (mesh.hasAttributes) warnings.push({ kind: "stl-attributes" } as const);
  if (mesh.skipped) warnings.push({ kind: "collapsed", count: mesh.skipped } as const);
  return { status: "ready", model: { format: "stl", mesh, warnings } } as const;
}

async function step(file: Blob, kernelBase?: string) {
  const { readStep, start } = await import("./step");
  const result = await readStep(file, () => start(kernelBase));
  if (result.status !== "ready") return result;
  // Group the text by name, but mark each affected occurrence, not every namesake.
  const marked = new Set<number>();
  for (const notice of result.model.warnings) {
    if (notice.kind === "step-shape") marked.add(notice.number - 1);
  }
  return {
    status: "ready",
    model: { ...result.model, marked, warnings: stepNotices(result.model.warnings) },
  } as const;
}

/** Read once inside the worker. Geometry and raw settings never leave it during opening. */
export async function readModel(name: string, file: Blob, kernelBase?: string) {
  const extension = fileExtension(name);
  if (extension === "gcode" || extension === "bgcode") return { status: "sliced" } as const;
  if (extension === "stl") return stl(file);
  if (extension === "step" || extension === "stp") return step(file, kernelBase);
  if (extension === "cad") {
    const result = await readSavedBodies(file);
    if (result.status !== "ready") return result;
    return { status: "ready", model: { format: "cad", bodies: result.bodies, warnings: [] } } as const;
  }
  if (extension === "3mf") {
    const project = await readPlates(file);
    if (project.status !== "ready") return project;
    return { status: "ready", model: { format: "3mf", project, warnings: project.warnings } } as const;
  }
  return { status: "unsupported" } as const;
}

type Read = Awaited<ReturnType<typeof readModel>>;
export type Model = Extract<Read, { status: "ready" }>["model"];
export type Refused = Exclude<Read, { status: "ready" }>;
