import { ArchiveError } from "@prism3d/shared/archive";
import type { RevisionSelection } from "@prism3d/shared/library";
import { IDENTITY } from "../../../../../shared/web/src/viewport/geometry";
import { EDITABLE_METADATA_BYTES, EDITABLE_PLATES, type SavedPlate } from "../import/editable-manifest";
import { readPlates } from "../import/plates";
import { projectParts, type Warning } from "../import/settings";
import { savedDraftParts } from "./draft-parts";
import { PRUSA_PAINT, paintVersions, type WriteLoss } from "./editable-audit";
import { credit, EditableOrigins } from "./editable-origins";
import { EditablePackage, type Leaf } from "./editable-package";
import { type LocalPlanBudget, type SavedTarget, savePlan } from "./editable-plan";
import { auditSource } from "./editable-source-audit";
import type { DocumentSnapshot, Plate } from "./editor-document";
import { partKey } from "./part-placements";
import { projectParts as placedParts } from "./part-projection";
import { drawablePlacement } from "./preview";
import { plateTransform } from "./preview-occurrences";
import { type Occurrence, type PartSource, plateOrigin } from "./source-parts";

export type WriteResult =
  | { readonly status: "ready"; readonly file: Blob }
  | { readonly status: "converted"; readonly file: Blob; readonly losses: readonly WriteLoss[] }
  | { readonly status: "review"; readonly losses: readonly WriteLoss[]; readonly canSave: boolean }
  | { readonly status: "stale" | "cancelled" | "too-large" | "unavailable" };

export interface WriteDocument {
  readonly document: DocumentSnapshot;
  readonly revisions: readonly (readonly [number, RevisionSelection])[];
  readonly approved?: readonly WriteLoss[];
}

type SourceAt = (id: number) => PartSource | undefined;
type ProjectedPlate = { readonly plate: Plate; readonly parts: Iterable<Occurrence> };
const maxLosses = 256;

function lossReport() {
  const rows = new Map<string, WriteLoss>();
  let blocked = false;
  const record = (source: string, path: string, detail: string) => {
    const row = { source: source.slice(0, 4096), path, detail: detail.slice(0, 4096) };
    const key = JSON.stringify(row);
    if (rows.size >= maxLosses && !rows.has(key)) throw new ArchiveError("too-large");
    rows.set(key, row);
  };
  const source = (name: string) => (path: string, detail: string) => {
    blocked = true;
    record(name, path, detail);
  };
  return {
    review() {
      if (!rows.size) return;
      const losses = Array.from(rows.values()).sort(
        (a, b) => order(a.source, b.source) || order(a.path, b.path) || order(a.detail, b.detail),
      );
      return { status: "review", canSave: !blocked, losses } as const;
    },
    source,
    audit: (name: string) => ({
      block: source(name),
      omit: (path: string, detail: string) => record(name, path, detail),
    }),
  };
}

const order = (a: string, b: string) => (a < b ? -1 : Number(a > b));

function projection(
  primary: PartSource,
  document: DocumentSnapshot,
  sourceAt: SourceAt,
  loss: ReturnType<typeof lossReport>,
) {
  const plates: ProjectedPlate[] = [];
  const origin = loss.source(primary.name);
  for (const plate of document.plates) {
    if (!plateOrigin(primary.model, plate.sourceNumber)) {
      origin("", `Unknown origin for ${plate.id}`);
      continue;
    }
    const parts = placedParts(primary, plate.sourceNumber, plate.membership, (ref) =>
      sourceAt(ref.source)?.resolve(ref),
    );
    if (!parts) {
      origin("", `Unresolved membership for ${plate.id}`);
      continue;
    }
    plates.push({ plate, parts });
  }
  return plates;
}

function named({ name, ref }: Occurrence) {
  const label = name || `Part ${ref.index + 1}`;
  return ref.copy === undefined ? label : `${label} (copy ${ref.copy})`;
}

function leaves(part: Occurrence): readonly Leaf[] {
  if (part.kind === "mesh") return [{ mesh: part.mesh, at: part.correction ?? IDENTITY }];
  const origin = part.origin;
  if (!origin) return [];
  return part.item.parts.map(({ mesh, matrix, name }) => ({
    mesh,
    name,
    at: plateTransform(matrix, origin, part.correction),
  }));
}

function style(sources: Iterable<PartSource>, loss: ReturnType<typeof lossReport>) {
  const versions = new Map<string, string>();
  for (const source of sources) {
    if (source.model.format !== "3mf") continue;
    const { project } = source.model;
    const used = [...project.paint.keys()].some((mesh) =>
      [...mesh.attributes.values()].some(({ namespace }) => namespace === PRUSA_PAINT),
    );
    if (!used) continue;
    const entries = new Map(paintVersions(project));
    for (const key of [
      "MmPaintingVersion",
      "FdmSupportsPaintingVersion",
      "SeamPaintingVersion",
      "FuzzySkinPaintingVersion",
    ]) {
      const version = entries.get(key)?.trim() ?? "1";
      const known = versions.get(key);
      if (known !== undefined && known !== version) loss.source(source.name)("", `Incompatible face encoding: ${key}`);
      versions.set(key, version);
    }
  }
  return Array.from(versions, ([key, value]) => [`slic3r:${key}`, value] as const);
}

function sourceRefs(primary: PartSource, document: DocumentSnapshot, sourceAt: SourceAt) {
  const ids = new Set([primary.id]);
  for (const plate of document.plates) for (const { source } of plate.membership.added) ids.add(source);
  const sources = new Map<number, PartSource>();
  for (const id of ids) {
    const source = sourceAt(id);
    if (!source) return;
    sources.set(id, source);
  }
  return sources;
}

function originalProfile(source: PartSource) {
  if (source.model.format !== "3mf") return;
  const warnings: Warning[] = [];
  const { profile } = projectParts(source.model.project.source, warnings);
  return profile;
}

function placementSource(part: Occurrence, sources: ReadonlyMap<number, PartSource>, ancestry: EditableOrigins) {
  const source = sources.get(part.ref.source);
  const origin = ancestry.item(part.ref.source, part.ref.index);
  if (!source || origin === undefined) throw new ArchiveError("damaged");
  return { source, origin };
}

function placements(
  { plate, parts }: ProjectedPlate,
  sources: ReadonlyMap<number, PartSource>,
  write: EditablePackage,
  ancestryOf: EditableOrigins,
  loss: ReturnType<typeof lossReport>,
  budget: LocalPlanBudget,
): SavedPlate {
  const draft = savedDraftParts(plate.draftParts);
  const locked = new Set(plate.lockedParts.map(partKey));
  const placed: SavedPlate["parts"][number][] = [];
  const targets = new Map<string, SavedTarget>();
  for (const part of parts) {
    const { source, origin } = placementSource(part, sources, ancestryOf);
    const geometry = leaves(part);
    if (!geometry.length || !geometry.every(({ at }) => drawablePlacement(at))) {
      loss.source(source.name)("", `Unrepresentable placement: ${named(part)}`);
      continue;
    }
    const entry = write.add(named(part), part.printable, geometry);
    const key = partKey(part.ref);
    placed.push({ ...entry, locked: locked.delete(key), source: origin, ...draft.take(key) });
    targets.set(key, { kind: part.kind, item: entry.item, printable: part.printable, leaves: geometry.length });
  }
  if (locked.size) loss.source("")("", `Unresolved part lock on ${plate.id}`);
  const plan = savePlan(plate.plan, targets, budget);
  if (plan === undefined || !draft.complete()) loss.source("")("", `Unresolved part settings on ${plate.id}`);
  const { id, name, locked: plateLocked, draftProcess } = plate;
  return { id, name, locked: plateLocked, parts: placed, plan: plan ?? null, ...(draftProcess && { draftProcess }) };
}

async function verifySaved(file: Blob, source: string, losses: readonly WriteLoss[] | undefined): Promise<WriteResult> {
  const reread = await readPlates(file);
  if (reread.status === "too-large") return { status: "too-large" };
  if (reread.status !== "ready" || reread.warnings.length)
    return {
      status: "review",
      canSave: false,
      losses: [{ source, path: "", detail: "Generated 3MF did not reopen cleanly" }],
    };
  return losses ? { status: "converted", file, losses } : { status: "ready", file };
}

function unapproved(review: ReturnType<ReturnType<typeof lossReport>["review"]>, approved: WriteDocument["approved"]) {
  if (!review) return approved ? ({ status: "stale" } as const) : undefined;
  if (!review.canSave || JSON.stringify(review.losses) !== JSON.stringify(approved)) return review;
  return undefined;
}

async function buildEditable(
  primary: PartSource,
  sources: Map<number, PartSource>,
  { document, revisions, approved }: WriteDocument,
): Promise<WriteResult> {
  const loss = lossReport();
  for (const source of sources.values()) await auditSource(source, loss.audit(source.name));
  const versions = style(sources.values(), loss);
  const projected = projection(primary, document, (id) => sources.get(id), loss);
  const review = loss.review();
  const refusal = unapproved(review, approved);
  if (refusal) return refusal;
  const author = new EditableOrigins(sources.values(), new Map(revisions));
  const write = new EditablePackage([...credit(primary), ...versions]);
  const budget = { remaining: EDITABLE_METADATA_BYTES };
  const plates = projected.map((plate) => placements(plate, sources, write, author, loss, budget));
  const unsupported = loss.review();
  if (unsupported?.canSave === false) return unsupported;
  const { plates: originalPlates, ...settings } = document;
  const file = await write.finish(
    { version: 1, ...settings, plates, origins: author.entries },
    originalProfile(primary),
  );
  return verifySaved(file, primary.name, review?.losses);
}

export async function writeEditable(
  primary: PartSource,
  sourceAt: SourceAt,
  request: WriteDocument,
): Promise<WriteResult> {
  const { document } = request;
  if (!document.plates.length || document.plates.length > EDITABLE_PLATES) return { status: "too-large" };
  const sources = sourceRefs(primary, document, sourceAt);
  if (!sources) return { status: "unavailable" };
  try {
    return await buildEditable(primary, sources, request);
  } catch (error) {
    if (error instanceof RangeError || (error instanceof ArchiveError && error.reason === "too-large"))
      return { status: "too-large" };
    return { status: "unavailable" };
  }
}
