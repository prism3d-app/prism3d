import { ArchiveError } from "@prism3d/shared/archive";
import { type ReadThreeMf, readThreeMf } from "@prism3d/shared/three-mf";
import { assignments } from "./assignments";
import { locatePlates, type Plate, prusaPlates, singlePlate } from "./layout";
import { type Bed, bedShape, type Model, type Settings, settings, type Warning } from "./settings";
import type { ObjectSettings } from "./volumes";

export interface Project {
  readonly status: "ready";
  readonly source: Model;
  readonly application: string | null;
  readonly isSlicerProject: boolean;
  readonly bed: Bed | null;
  readonly settings: Settings;
  readonly objects: ReadonlyMap<number, ObjectSettings>;
  readonly plates: readonly Plate[];
  readonly warnings: readonly Warning[];
}

type Opened = Project | { readonly status: "sliced" } | Exclude<ReadThreeMf, { status: "ready" }>;

function isProject(model: Model) {
  return [
    "project_settings.config",
    "model_settings.config",
    "slic3r_pe.config",
    "slic3r_pe_model.config",
    "prusaslicer3_project.json",
  ].some((file) => model.metadata.has(`metadata/${file}`));
}

function layout(
  model: Model,
  bed: Bed | null,
  application: string | null,
  listed: ReturnType<typeof assignments>["listed"],
) {
  if (!listed) {
    const first = singlePlate(model.items, bed);
    if (bed && first.outside.length && model.metadata.has("metadata/slic3r_pe.config")) {
      return prusaPlates(model.items, bed, application) ?? [first];
    }
    return [first];
  }
  const plates = locatePlates(listed.plates, bed);
  if (listed.missing.length) {
    const next = Math.max(...plates.map(({ number }) => number)) + 1;
    plates.push({ ...singlePlate(listed.missing, bed, next), origin: null });
  }
  return plates;
}

function project(source: Model): Project {
  const warnings: Warning[] = [];
  const values = settings(source, warnings);
  const bed = bedShape(values);
  if (!bed && values.has("printable_area")) {
    warnings.push({ kind: "settings", path: "Metadata/project_settings.config", key: "printable_area" });
  }
  if (!bed && values.has("bed_shape")) {
    warnings.push({ kind: "settings", path: "Metadata/Slic3r_PE.config", key: "bed_shape" });
  }
  const application = source.documents.get(source.model)?.metadata.get("Application") ?? null;
  const { listed, objects } = assignments(source, warnings);
  const plates = layout(source, bed, application, listed);
  const unknown = plates.filter(({ origin }) => !origin).map(({ number }) => number);
  if (unknown.length) warnings.push({ kind: "layout", plates: unknown });
  for (const document of source.documents.values()) {
    for (const feature of document.unsupported) warnings.push({ kind: "feature", path: document.path, feature });
  }
  return {
    status: "ready",
    source,
    application,
    isSlicerProject: isProject(source),
    bed,
    settings: values,
    objects,
    plates,
    warnings,
  };
}

/** Local worker entry. G-code alongside editable geometry is not a reason to discard the build. */
export async function readPlates(file: Blob): Promise<Opened> {
  const model = await readThreeMf(file);
  if (model.status !== "ready") return model;
  if (!model.items.length) return { status: "sliced" };
  try {
    return project(model);
  } catch (error) {
    if (!(error instanceof ArchiveError)) throw error;
    if (error.reason === "too-large") return { status: "too-large", at: error.path, limit: "metadata" };
    return { status: error.reason, at: error.path };
  }
}
