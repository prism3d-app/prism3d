import type { BuildItem } from "@prism3d/shared/three-mf";
import { EDITABLE_KEY } from "../import/editable-manifest";
import type { Project } from "../import/plates";
import type { Point } from "../import/settings";
import { id, type Volume } from "../import/volumes";
import type { EditorPlateId } from "./editor-document";
import { objectId, volumeId } from "./part-plan";
import { CONTROL_BYTES, type Input, type Issue, type Projection, projection } from "./plate-input";
import { PlateMeshes } from "./plate-meshes";
import { hasMaterialHeader } from "./prepare-stl";
import type { Model } from "./read-model";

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

// 3MF row vectors -> protocol 1 row-major 3x4. The reader already composed all component matrices in mm.
function placement(matrix: readonly number[], [x, y]: Point) {
  const [a, b, c, d, e, f, g, h, i, u = 0, v = 0, w] = matrix;
  return [a, d, g, u - x, b, e, h, v - y, c, f, i, w].map(Number);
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

function assignment(kind: Part["kind"], painted: boolean, parent: string | undefined, extruder: string | undefined) {
  if (kind === "solid") return materialSlot(parent, extruder);
  return painted || extruder !== undefined ? "material" : null;
}

function volume(project: Project, item: BuildItem, span: Span, origin: Point, meshes: PlateMeshes): Part | Issue {
  const { part, first, count, settings } = span;
  const source = item.parts[part];
  if (!source || !count || source.mesh.skippedFaces.length) return "geometry";
  const kind = roleOf(span);
  if (!kind) return "volume";
  const paint = meshes.paint(source.mesh, project.paint, first, count);
  if (typeof paint === "string") return paint;
  const parent = project.objects.get(item.id)?.settings.get("extruder");
  const material = assignment(kind, paint.length > 0, parent, settings.get("extruder"));
  if (material === "material") return material;
  const mesh = meshes.capture(source.mesh, first, count);
  if (!mesh) return "too-large";
  return {
    id: volumeId(item.index, part, first),
    kind,
    transform: placement(source.matrix, origin),
    material,
    mesh,
    paint,
  };
}

function projectObjects(project: Project, number: number, meshes: PlateMeshes): Instance[] | Issue {
  const plate = project.plates.find((plate) => plate.number === number);
  if (!plate?.origin) return "layout";
  const objects: Instance[] = [];
  // Cap repeated volume expansion even before the final control message size check.
  let remaining = CONTROL_BYTES / 64;
  for (const item of plate.items) {
    if (!item.printable) continue;
    const parts: Part[] = [];
    for (const span of spans(project, item)) {
      if (--remaining < 0) return "too-large";
      const part = volume(project, item, span, plate.origin, meshes);
      if (typeof part === "string") return part;
      parts.push(part);
    }
    if (!parts.some(({ kind }) => kind === "solid")) return "volume";
    objects.push({ id: objectId(item.index), parts });
  }
  return objects;
}

function plainObjects(model: Exclude<Model, { format: "3mf" }>, meshes: PlateMeshes): Instance[] | Issue {
  const bodies = model.format === "stl" ? [{ mesh: model.mesh }] : model.bodies;
  const parts: Part[] = [];
  for (const [i, body] of bodies.entries()) {
    const source = body.mesh;
    const count = "triangles" in source ? source.triangles.length / 3 : source.points.length / 9;
    const mesh = meshes.capture(source, 0, count);
    if (!mesh) return "too-large";
    parts.push({
      id: volumeId(0, i, 0),
      kind: "solid",
      mesh,
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0],
      material: 0,
      paint: [],
    });
  }
  return [{ id: objectId(0), parts }];
}

async function objectsFor(model: Model, file: Blob | null, number: number, meshes: PlateMeshes) {
  if (model.format === "3mf") return sourceIssue(model.project) ?? projectObjects(model.project, number, meshes);
  if (number !== 1 || model.warnings.length) return "geometry";
  if (model.format === "stl" && file && (await hasMaterialHeader(file))) return "material";
  return plainObjects(model, meshes);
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

export async function snapshot(
  model: Model,
  file: Blob | null,
  number: number,
  id: EditorPlateId,
  request: unknown,
): Promise<Input | Issue> {
  const plan = projection(request);
  if (!plan) return "unavailable";
  const incompatible = planIssue(plan);
  if (incompatible) return incompatible;
  const meshes = new PlateMeshes(plan.limits.maxInputBytes);
  const objects = await objectsFor(model, file, number, meshes);
  if (typeof objects === "string") return objects;
  const issue = supported(objects, plan);
  if (issue) return issue;
  const { materials, layerHeights } = plan.edits;
  const plate = JSON.stringify({ id, units: "mm", materials, objects, layerHeights });
  return plate.length > CONTROL_BYTES ? "too-large" : { plate, meshes: meshes.bytes };
}
