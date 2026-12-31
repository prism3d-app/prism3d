import { ArchiveError } from "@prism3d/shared/archive";
import { type ReadThreeMf, readThreeMf } from "@prism3d/shared/three-mf";
import { assignments } from "./assignments";
import { EDITABLE_KEY, type RestoredManifest, readEditableManifest } from "./editable-manifest";
import { editorPlate, locatePlates, type Plate, prusaPlates, singlePlate } from "./layout";
import { type Painting, painting } from "./paint";
import { type Bed, type Model, projectParts, type Settings, settings, type Warning } from "./settings";
import type { ObjectSettings } from "./volumes";

export interface Project {
  readonly status: "ready";
  readonly source: Model;
  readonly application: string | null;
  readonly isSlicerProject: boolean;
  readonly bed: Bed | null;
  readonly settings: Settings;
  readonly objects: ReadonlyMap<number, ObjectSettings>;
  readonly paint: Painting;
  readonly plates: readonly Plate[];
  readonly warnings: readonly Warning[];
  readonly editable?: RestoredManifest;
}

type Opened = Project | { readonly status: "sliced" } | Exclude<ReadThreeMf, { status: "ready" }>;

function layout(
  model: Model,
  bed: Bed | null,
  inferPrusaBeds: boolean,
  application: string | null,
  listed: ReturnType<typeof assignments>["listed"],
) {
  if (!listed) {
    const first = singlePlate(model.items, bed);
    if (bed && first.outside.length && inferPrusaBeds) {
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

function documentWarnings(source: Model, warnings: Warning[]) {
  // Count lost faces once per definition, even if several plates use the same mesh.
  for (const { path, objects, unsupported } of source.documents.values()) {
    for (const { id, shape } of objects.values()) {
      if ("skippedFaces" in shape && shape.skippedFaces.length) {
        warnings.push({ kind: "collapsed", path, object: id, count: shape.skippedFaces.length });
      }
    }
    for (const feature of unsupported) warnings.push({ kind: "feature", path, feature });
  }
}

function editorLayout(source: Model, editable: RestoredManifest, bed: Bed | null) {
  const items = new Map(source.items.map((item) => [item.index, item]));
  return editable.plates.map(({ name, parts }, index) => {
    const selected: (typeof source.items)[number][] = [];
    for (const { item } of parts) {
      const entry = items.get(item);
      if (!entry) throw new ArchiveError("damaged", EDITABLE_KEY);
      selected.push(entry);
    }
    return editorPlate({ number: index + 1, name, items: selected, settings: new Map() }, bed);
  });
}

function project(source: Model, editable?: RestoredManifest): Project {
  const warnings: Warning[] = [];
  const parts = projectParts(source, warnings);
  const { values, bed } = settings(parts.profile, warnings);
  const application = source.documents.get(source.model)?.metadata.get("Application") ?? null;
  const { listed, objects } = assignments(source, parts.table, warnings);
  const paint = painting(source, warnings);
  const plates = editable
    ? editorLayout(source, editable, bed)
    : layout(source, bed, parts.profile?.format === "ini", application, listed);
  const unknown = plates.filter(({ origin }) => !origin).map(({ number }) => number);
  if (unknown.length) warnings.push({ kind: "layout", plates: unknown });
  documentWarnings(source, warnings);
  return {
    status: "ready",
    source,
    application,
    isSlicerProject: parts.isSlicerProject,
    bed,
    settings: values,
    objects,
    paint,
    plates,
    warnings,
    ...(editable && { editable }),
  };
}

/** Local worker entry. G-code alongside editable geometry is not a reason to discard the build. */
export async function readPlates(file: Blob): Promise<Opened> {
  const model = await readThreeMf(file, undefined, { emptyBuildMetadata: EDITABLE_KEY });
  if (model.status !== "ready") return model;
  try {
    const editable = readEditableManifest(model);
    if (!model.items.length && !editable) return { status: "sliced" };
    return project(model, editable);
  } catch (error) {
    if (!(error instanceof ArchiveError)) throw error;
    if (error.reason === "too-large") return { status: "too-large", at: error.path, limit: "metadata" };
    return { status: error.reason, at: error.path };
  }
}
