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

interface Units {
  readonly perMillimetre: number;
  readonly name: "millimeter" | "inch";
}

const units: Record<ExportUnit, Units> = {
  mm: { perMillimetre: 1, name: "millimeter" },
  in: { perMillimetre: 1 / INCH, name: "inch" },
};

interface Chosen extends ExportBody {
  readonly solid: Body;
}

/** The triangles of each solid, in the file's unit, and the bodies whose surface has a gap. */
async function writeMeshes(
  engine: Engine,
  chosen: readonly Chosen[],
  file: Exclude<ExportFile, { format: "step" }>,
  title: string,
): Promise<Exported> {
  const unit = units[file.unit];
  const made = chosen.map(({ id, name, solid }) => ({
    id,
    name,
    mesh: welded(engine.mesh(solid, details[file.detail])),
  }));
  const open = made.filter(({ mesh }) => !isWatertight(mesh)).map(({ id }) => id);
  const bodies = made.map(({ name, mesh }) => ({ name, mesh: scaled(mesh, unit.perMillimetre) }));
  if (file.format === "stl") return { file: writeStl(bodies.map(({ mesh }) => mesh)), open };
  const notes = new Map([
    ["Title", title],
    ["Application", "Prism3D CAD"],
  ]);
  return { file: await writeThreeMf(bodies, unit.name, notes), open };
}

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
  const solids = chosen.flatMap((body) => {
    const solid = shown.get(body.id);
    return solid ? [{ ...body, solid }] : [];
  });
  if (!solids.length || solids.length !== chosen.length) return undefined;
  if (file.format === "step") {
    const text = engine.step(solids.map(({ solid }) => solid));
    return { file: new Blob([text], { type: "model/step" }), open: [] };
  }
  return writeMeshes(engine, solids, file, title);
}
