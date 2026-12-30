import type { Body, Engine, MeshDetail } from "../engine/engine";
import { isWatertight, scaled, welded } from "./mesh";
import { writeStl } from "./stl";
import { writeThreeMf } from "./three-mf";

export type ExportUnit = "mm" | "in";
export type ExportDetail = "coarse" | "standard" | "fine";

/** What to write. Only a mesh has a detail: STEP holds the exact solids. */
export type ExportFile =
  | { readonly format: "3mf" | "stl"; readonly unit: ExportUnit; readonly detail: ExportDetail }
  | { readonly format: "step" };

export interface ExportBody {
  readonly id: string;
  readonly name: string;
}

export interface Exported {
  readonly file: Blob;
  /** The bodies whose mesh does not close, by ID. The file holds them as they are. */
  readonly open: readonly string[];
}

/** A chord may stray this far from the surface in millimetres, and turn this far between points in radians. */
const details: Readonly<Record<ExportDetail, MeshDetail>> = {
  coarse: { linear: 0.1, angular: 0.5 },
  standard: { linear: 0.02, angular: 0.3 },
  fine: { linear: 0.005, angular: 0.1 },
};

const INCH = 25.4;

/**
 * The file for these bodies of the result in view. Undefined when one of them is not in it, or none was chosen.
 * `title` is the design's name.
 */
export async function writeExport(
  engine: Engine,
  shown: ReadonlyMap<string, Body>,
  chosen: readonly ExportBody[],
  file: ExportFile,
  title: string,
): Promise<Exported | undefined> {
  const solids = chosen.flatMap(({ id }) => shown.get(id) ?? []);
  if (!solids.length || solids.length !== chosen.length) return undefined;
  if (file.format === "step") {
    return { file: new Blob([engine.step(solids)], { type: "model/step" }), open: [] };
  }
  const meshes = solids.map((solid) => welded(engine.mesh(solid, details[file.detail])));
  const open = chosen.flatMap(({ id }, at) => (meshes[at] && isWatertight(meshes[at]) ? [] : [id]));
  const inUnit = meshes.map((mesh) => scaled(mesh, file.unit === "in" ? 1 / INCH : 1));
  if (file.format === "stl") return { file: writeStl(inUnit), open };
  const bodies = chosen.map(({ name }, at) => ({
    name,
    mesh: inUnit[at] ?? { points: new Float32Array(), triangles: new Uint32Array() },
  }));
  const notes = new Map([
    ["Title", title],
    ["Application", "Prism3D CAD"],
  ]);
  return { file: await writeThreeMf(bodies, file.unit === "in" ? "inch" : "millimeter", notes), open };
}
