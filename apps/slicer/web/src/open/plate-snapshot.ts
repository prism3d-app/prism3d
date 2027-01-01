import type { BuildItem } from "@prism3d/shared/three-mf";
import type { Transform } from "@prism3d/shared/viewport";
import { IDENTITY } from "../../../../../shared/web/src/viewport/geometry";
import { EDITABLE_KEY } from "../import/editable-manifest";
import type { Project } from "../import/plates";
import { id, type ObjectSettings, type Volume } from "../import/volumes";
import type { EditorPlateId } from "./editor-document";
import { emptyMembership } from "./part-membership";
import type { PartPlacement } from "./part-placements";
import { objectId, volumeId } from "./part-plan";
import { projectParts } from "./part-projection";
import { CONTROL_BYTES, type Input, type Issue, type Projection, projection } from "./plate-input";
import { PlateMeshes } from "./plate-meshes";
import { hasMaterialHeader } from "./prepare-stl";
import { plateTransform } from "./preview-occurrences";
import { type Occurrence, type PartSource, plateOrigin } from "./source-parts";

export interface SnapshotRequest {
  readonly plate: number;
  readonly editorPlate: EditorPlateId;
  readonly plan: Projection;
  readonly placements?: readonly PartPlacement[];
}

interface Part {
  readonly id: string;
  readonly mesh: string;
  readonly transform: readonly number[];
  readonly material: number | null;
  readonly paint: readonly { readonly face: number; readonly material: number }[];
  readonly kind: "solid" | "modifier" | "negative";
}
interface Instance {
  readonly id: string;
  readonly parts: readonly Part[];
}

// Protocol 1 uses row-major 3x4, unlike the editor's basis vectors and origin.
function placement([x, y, z, at]: Transform) {
  return [x[0], y[0], z[0], at[0], x[1], y[1], z[1], at[1], x[2], y[2], z[2], at[2]];
}

function sourceIssue(project: Project): Issue | undefined {
  for (const warning of project.warnings) {
    if (warning.kind === "modifier") return "volume";
    if (warning.kind === "paint" || warning.kind === "feature") return "face-attribute";
    if (warning.kind === "settings") return "source-settings";
  }
  // The importer retains sidecars it doesn't interpret. In particular don't erase native Z ranges or layer events.
  for (const path of project.source.metadata.keys()) {
    if (!sliceMetadata(path)) {
      return "source-settings";
    }
  }
  return undefined;
}

function sliceMetadata(path: string) {
  return (
    path === EDITABLE_KEY ||
    /^metadata\/(project_settings|model_settings|slic3r_pe|slic3r_pe_model)\.config$/.test(path)
  );
}

function materialSlot(object: string | undefined, part: string | undefined) {
  // A zero on a part inherits its object's one-based extruder. A bare mesh uses the first slot.
  const assigned = part === undefined || part === "0" ? object : part;
  return assigned === undefined ? 0 : id(assigned) - 1;
}

type Span = Pick<Volume, "role" | "first" | "count" | "part" | "settings">;
function spans(project: Project, item: BuildItem): readonly Span[] {
  return (
    project.objects.get(item.id)?.volumes ??
    item.parts.map(
      ({ mesh }, part): Span => ({
        role: "model",
        first: 0,
        count: mesh.triangles.length / 3,
        part,
        settings: new Map(),
      }),
    )
  );
}

function roleOf(span: Span) {
  if (span.role === "model") return "solid";
  if (span.role === "modifier" || span.role === "negative") return span.role;
  return null;
}

function assignment(kind: Part["kind"], painted: boolean, parent: ObjectSettings | undefined, span: Span) {
  const extruder = span.settings.get("extruder");
  if (kind === "solid") return materialSlot(parent?.settings.get("extruder"), extruder);
  return painted || extruder !== undefined ? "material" : null;
}

// Source face numbers must still address the original mesh for paint and local settings.
function sourceLeaf(item: BuildItem, { part, count }: Span) {
  const source = item.parts[part];
  if (!source || !count || source.mesh.skippedFaces.length) return;
  return source;
}

function volume(
  project: Project,
  occurrence: Extract<Occurrence, { kind: "3mf" }>,
  span: Span,
  meshes: PlateMeshes,
): Part | Issue {
  const { item, origin, correction } = occurrence;
  if (!origin) return "layout";
  const { part, first, count } = span;
  const source = sourceLeaf(item, span);
  if (!source) return "geometry";
  const kind = roleOf(span);
  if (!kind) return "volume";
  const paint = meshes.paint(source.mesh, project.paint, first, count);
  if (typeof paint === "string") return paint;
  const material = assignment(kind, paint.length > 0, project.objects.get(item.id), span);
  if (material === "material") return material;
  const mesh = meshes.capture(source.mesh, first, count);
  if (!mesh) return "too-large";
  return {
    id: volumeId(item.index, part, first),
    kind,
    transform: placement(plateTransform(source.matrix, origin, correction)),
    material,
    mesh,
    paint,
  };
}

function projectObjects(project: Project, occurrences: Iterable<Occurrence>, meshes: PlateMeshes): Instance[] | Issue {
  const objects: Instance[] = [];
  // Cap repeated volume expansion even before the final control message size check.
  let remaining = CONTROL_BYTES / 64;
  for (const occurrence of occurrences) {
    if (occurrence.kind !== "3mf") return "geometry";
    const { item } = occurrence;
    if (!item.printable) continue;
    const parts: Part[] = [];
    for (const span of spans(project, item)) {
      if (--remaining < 0) return "too-large";
      const part = volume(project, occurrence, span, meshes);
      if (typeof part === "string") return part;
      parts.push(part);
    }
    if (!parts.some(({ kind }) => kind === "solid")) return "volume";
    objects.push({ id: objectId(item.index), parts });
  }
  return objects;
}

function plainObjects(occurrences: Iterable<Occurrence>, meshes: PlateMeshes): Instance[] | Issue {
  const parts: Part[] = [];
  for (const body of occurrences) {
    if (body.kind !== "mesh") return "geometry";
    const source = body.mesh;
    const count = source.triangles ? source.triangles.length / 3 : source.points.length / 9;
    const mesh = meshes.capture(source, 0, count);
    if (!mesh) return "too-large";
    parts.push({
      id: volumeId(0, body.ref.index, 0),
      kind: "solid",
      mesh,
      transform: placement(body.correction ?? IDENTITY),
      material: 0,
      paint: [],
    });
  }
  return [{ id: objectId(0), parts }];
}

async function objectsFor(primary: PartSource, { plate, placements = [] }: SnapshotRequest, meshes: PlateMeshes) {
  const { model, file } = primary;
  if (!plateOrigin(model, plate)) return "layout";
  const parts = projectParts(primary, plate, { ...emptyMembership, placements }, () => undefined);
  if (!parts) return "geometry";
  if (model.format === "3mf") return sourceIssue(model.project) ?? projectObjects(model.project, parts, meshes);
  if (model.warnings.length) return "geometry";
  if (model.format === "stl" && (await hasMaterialHeader(file))) return "material";
  return plainObjects(parts, meshes);
}

const invalidSlot = (slot: number, count: number) => slot < 0 || slot >= count;

function partIssue(
  { kind, paint, material }: Part,
  { features }: Projection["limits"],
  slots: number,
): Issue | undefined {
  if (kind !== "solid" && !features.includes(kind)) return kind;
  if (paint.length && !features.includes("paint")) return "paint";
  if (material !== null && invalidSlot(material, slots)) return "material";
  if (paint.some((row) => row.material >= slots)) return "material";
  return undefined;
}

function planIssue({ edits, limits, local }: Projection): Issue | undefined {
  const { features, tools } = limits;
  const slots = edits.materials.length;
  if (edits.materials.some((tool) => tool >= tools)) return "material";
  if (slots > 1 && !features.includes("multiMaterial")) return "multiMaterial";
  if (edits.layerHeights.length && !features.includes("layerHeights")) return "layerHeights";
  if (local.length && !features.includes("localSettings")) return "localSettings";
  return undefined;
}

function supported(objects: readonly Instance[], { edits, limits, local }: Projection): Issue | undefined {
  if (!objects.length) return "geometry";
  const missing = new Set(local);
  for (const object of objects) {
    missing.delete(object.id);
    for (const part of object.parts) {
      missing.delete(part.id);
      const issue = partIssue(part, limits, edits.materials.length);
      if (issue) return issue;
    }
  }
  return missing.size ? "localSettings" : undefined;
}

export async function snapshot(primary: PartSource, request: SnapshotRequest): Promise<Input | Issue> {
  const plan = projection(request.plan);
  if (!plan) return "unavailable";
  const incompatible = planIssue(plan);
  if (incompatible) return incompatible;
  const meshes = new PlateMeshes(plan.limits.maxInputBytes);
  const objects = await objectsFor(primary, request, meshes);
  if (typeof objects === "string") return objects;
  const issue = supported(objects, plan);
  if (issue) return issue;
  const { materials, layerHeights } = plan.edits;
  const plate = JSON.stringify({ id: request.editorPlate, units: "mm", materials, objects, layerHeights });
  return plate.length > CONTROL_BYTES ? "too-large" : { plate, meshes: meshes.bytes };
}
