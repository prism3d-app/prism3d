import { type Bounds, bodyId, fitsScene, type Transform, type ViewBody } from "@prism3d/shared/viewport";
import { IDENTITY, unionBounds } from "../../../../../shared/web/src/viewport/geometry";
import { composePlacement } from "../placement/affine";
import { COPY_LIMIT, type CopyRequest } from "./editor-copy";
import type { EditorDocument, EditorPlateId } from "./editor-document";
import type { PlacementScene } from "./model-placement";
import { isPlacement, type PartPlacement } from "./part-placements";
import { drawablePlacement, MAX_PREVIEW_BODIES } from "./preview";
import type { PreviewOccurrence } from "./preview-selection";

const COPY_GAP_MM = 2;
const PLATE_GUIDES = 2;

export type CopySource = Pick<PreviewOccurrence, "bounds" | "name" | "start" | "end"> & PartPlacement;

export interface CopyPreview {
  readonly scene: PlacementScene;
  readonly bodies: readonly ViewBody[];
  readonly bounds: Bounds;
  /** Fill shows the exact reference outline it checked, not the model's preview grid. */
  readonly bed?: PlacementScene["bed"];
}

export interface CopyDraft extends CopyPreview {
  readonly possibleOverlap: boolean;
  apply(): boolean;
}

export interface CopySession {
  readonly selected: readonly CopySource[];
  readonly max: number;
  current(): boolean;
  preview(count: number): CopyDraft | undefined;
}

function shift([[x, y, z], [right, back, top]]: Bounds, offset: number): Bounds {
  return [
    [x + offset, y, z],
    [right + offset, back, top],
  ];
}

function overlaps([low, high]: Bounds, [otherLow, otherHigh]: Bounds) {
  return low[0] < otherHigh[0] && otherLow[0] < high[0] && low[1] < otherHigh[1] && otherLow[1] < high[1];
}

function translate(x: number): Transform {
  return [IDENTITY[0], IDENTITY[1], IDENTITY[2], [x, 0, 0]];
}

export function draftBodies(leaves: readonly ViewBody[], delta: Transform, copy: number): readonly ViewBody[] {
  return leaves.map((body) => ({
    ...body,
    id: bodyId(`copy-draft:${copy}:${body.id}`),
    transform: composePlacement(delta, body.transform ?? IDENTITY),
    translucent: true,
  }));
}

function propose(scene: PlacementScene, selected: readonly CopySource[], group: Bounds, count: number) {
  const stride = group[1][0] - group[0][0] + COPY_GAP_MM;
  const offsets = Array.from({ length: count }, (_, i) => (i + 1) * stride);
  const bodies: ViewBody[] = [];
  const requests: CopyRequest[] = [];
  let possibleOverlap = false;
  for (const source of selected) {
    const placements: Transform[] = [];
    const leaves = scene.bodies.slice(source.start, source.end);
    for (const [copy, offset] of offsets.entries()) {
      const delta = translate(offset);
      const transform = composePlacement(delta, source.transform);
      if (!isPlacement({ part: source.part, transform })) return;
      placements.push(transform);
      const bound = shift(source.bounds, offset);
      possibleOverlap ||= scene.occurrences.some(({ bounds }) => overlaps(bound, bounds));
      const preview = draftBodies(leaves, delta, copy);
      if (preview.some((body) => !drawablePlacement(body.transform))) return;
      bodies.push(...preview);
    }
    requests.push({ part: source.part, placements });
  }
  if (!fitsScene([...scene.bodies, ...bodies])) return;
  return { bodies, requests, bounds: unionBounds(group, shift(group, count * stride)), possibleOverlap };
}

/** Stage exactly what is drawn; only confirmation may allocate identities or write history. */
export function copySession(
  document: EditorDocument,
  plate: EditorPlateId,
  scene: PlacementScene,
  selected: readonly CopySource[],
): CopySession | undefined {
  const [first, ...rest] = selected;
  if (!first) return;
  const leaves = selected.reduce((total, { start, end }) => total + end - start, 0);
  const max = Math.floor(
    Math.min(COPY_LIMIT / selected.length, (MAX_PREVIEW_BODIES - PLATE_GUIDES - scene.bodies.length) / leaves),
  );
  if (max < 1) return;
  const group = rest.reduce((bounds, part) => unionBounds(bounds, part.bounds), first.bounds);
  const revision = document.revisions.geometry(plate);
  const current = () => !!document.read(plate) && document.revisions.geometry(plate) === revision;
  return {
    selected,
    max,
    current,
    preview(count) {
      if (!current() || !Number.isSafeInteger(count) || count < 1 || count > max) return;
      const draft = propose(scene, selected, group, count);
      if (!draft) return;
      return {
        scene,
        bodies: draft.bodies,
        bounds: draft.bounds,
        possibleOverlap: draft.possibleOverlap,
        apply: () => current() && !!document.copyParts(plate, draft.requests),
      };
    },
  };
}
