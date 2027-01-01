import { type Bounds, bodyId, fitsScene, type Transform, type ViewBody } from "@prism3d/shared/viewport";
import { IDENTITY } from "../../../../../shared/web/src/viewport/geometry";
import type { PointMm, PrintVolume } from "../physical-target/catalog";
import { composePlacement } from "../placement/affine";
import { plateLines } from "../placement/plate-grid";
import type { FillProposal } from "./arrange-projection";
import type { CopyRequest } from "./editor-copy";
import type { EditorDocument, EditorPlateId } from "./editor-document";
import { type CopyPreview, type CopySource, draftBodies } from "./model-copy";
import type { PlacementScene } from "./model-placement";
import type { PartRef } from "./part-membership";
import { isPlacement, partKey } from "./part-placements";
import { drawablePlacement } from "./preview";

type FillCopy = FillProposal["copies"][number];
type Effect = { request: CopyRequest; bodies: readonly ViewBody[]; bounds: Bounds };
export type FillDraft = CopyPreview & {
  readonly count: number;
  readonly counts: readonly { readonly part: PartRef; readonly count: number }[];
  readonly limited: boolean;
  apply(): boolean;
};

function translatedBounds([[left, front, bottom], [right, back, top]]: Bounds, [x, y]: PointMm): Bounds {
  return [
    [left + x, front + y, bottom],
    [right + x, back + y, top],
  ];
}

function effect(
  scene: PlacementScene,
  source: CopySource,
  { part, deltaMm }: FillCopy,
  index: number,
): Effect | undefined {
  const [x, y] = deltaMm;
  const delta: Transform = [IDENTITY[0], IDENTITY[1], IDENTITY[2], [x, y, 0]];
  const transform = composePlacement(delta, source.transform);
  if (!isPlacement({ part, transform })) return;
  const bodies = draftBodies(scene.bodies.slice(source.start, source.end), delta, index);
  if (bodies.some((body) => !drawablePlacement(body.transform))) return;
  return { request: { part, placements: [transform] }, bodies, bounds: translatedBounds(source.bounds, deltaMm) };
}

function dashedEdge(points: number[], start: PointMm, end: PointMm, z: number) {
  const [x, y] = start;
  const dx = end[0] - x;
  const dy = end[1] - y;
  const dashes = Math.max(2, Math.ceil(Math.hypot(dx, dy) / 8));
  for (let i = 0; i < dashes; i++) {
    const a = i / dashes;
    const b = (i + 0.55) / dashes;
    points.push(x + a * dx, y + a * dy, z, x + b * dx, y + b * dy, z);
  }
}

function outlines(points: number[], [[left, front, z], [right, back]]: Bounds) {
  const height = z + 0.02;
  dashedEdge(points, [left, front], [right, front], height);
  dashedEdge(points, [right, front], [right, back], height);
  dashedEdge(points, [right, back], [left, back], height);
  dashedEdge(points, [left, back], [left, front], height);
}

function boundary(points: number[]): ViewBody {
  return {
    id: bodyId("fill-draft:outlines"),
    geometry: { points: new Float32Array(points), lines: true },
    color: [0.46, 0.78, 0.97],
  };
}

function bedBounds({ outlineMm }: PrintVolume): Bounds {
  const x = outlineMm.map(([x]) => x);
  const y = outlineMm.map(([, y]) => y);
  return [
    [Math.min(...x), Math.min(...y), 0],
    [Math.max(...x), Math.max(...y), 0],
  ];
}

function requests(effects: readonly Effect[]) {
  const grouped = new Map<string, { part: CopyRequest["part"]; placements: Transform[] }>();
  for (const { request } of effects) {
    const key = partKey(request.part);
    const record = grouped.get(key) ?? { part: request.part, placements: [] };
    record.placements.push(...request.placements);
    grouped.set(key, record);
  }
  return Array.from(grouped.values());
}

function visiblePrefix(
  scene: PlacementScene,
  sources: readonly CopySource[],
  copies: FillProposal["copies"],
  guides: readonly ViewBody[],
) {
  const available = new Map(sources.map((source) => [partKey(source.part), source]));
  const resident = [...scene.bodies, ...guides];
  const drawn: ViewBody[] = [];
  const effects: Effect[] = [];
  const points: number[] = [];
  for (const [index, copy] of copies.entries()) {
    const source = available.get(partKey(copy.part));
    const next = source && effect(scene, source, copy, index);
    if (!next) return;
    const previousPoints = points.length;
    outlines(points, next.bounds);
    if (!fitsScene([...resident, ...drawn, ...next.bodies, boundary(points)])) {
      points.length = previousPoints;
      break;
    }
    effects.push(next);
    drawn.push(...next.bodies);
  }
  if (effects.length) drawn.push(boundary(points));
  return { effects, drawn };
}

/** Commit only the copy placements that survived the draw budget and appear in the preview. */
export function fillDraft(
  document: EditorDocument,
  plate: EditorPlateId,
  scene: PlacementScene,
  sources: readonly CopySource[],
  proposal: FillProposal,
  volume: PrintVolume,
  current: () => boolean,
): FillDraft | undefined {
  const bounds = bedBounds(volume);
  const preview = visiblePrefix(scene, sources, proposal.copies, plateLines(volume.outlineMm, bounds));
  if (!preview) return;
  const { effects, drawn } = preview;
  const transfers = requests(effects);
  return {
    scene,
    bed: volume.outlineMm,
    bounds,
    bodies: drawn,
    count: effects.length,
    counts: transfers.map(({ part, placements }) => ({ part, count: placements.length })),
    limited: proposal.limited || effects.length !== proposal.copies.length,
    apply: () => !!effects.length && current() && !!document.copyParts(plate, transfers),
  };
}

type FillChoice = {
  readonly parts: readonly CopySource[];
  readonly unlocked: readonly CopySource[];
  current(): boolean;
};
type ReadFill = (
  plate: EditorPlateId,
  keys: readonly string[],
  volume: PrintVolume,
) => Promise<FillProposal | undefined>;

export function fillSession(
  document: EditorDocument,
  plate: EditorPlateId,
  scene: PlacementScene,
  chosen: FillChoice,
  volume: PrintVolume,
  read: ReadFill,
) {
  const { parts, unlocked, current } = chosen;
  return {
    status: "ready" as const,
    selected: parts,
    locked: parts.filter((part) => !unlocked.includes(part)),
    current,
    run: async () => {
      const proposal = await read(
        plate,
        unlocked.map(({ part }) => partKey(part)),
        volume,
      );
      return proposal && current() ? fillDraft(document, plate, scene, unlocked, proposal, volume, current) : undefined;
    },
  };
}
