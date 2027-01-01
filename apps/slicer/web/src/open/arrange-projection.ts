import type { Bounds } from "@prism3d/shared/viewport";
import { IDENTITY, unionBounds } from "../../../../../shared/web/src/viewport/geometry";
import type { PointMm, PrintVolume } from "../physical-target/catalog";
import { arrangeBounds } from "../placement/arrange";
import { fillBounds } from "../placement/fill";
import { COPY_LIMIT } from "./editor-copy";
import { label } from "./model-summary";
import type { PartRef } from "./part-membership";
import { partKey } from "./part-placements";
import { placedMeshBounds } from "./placed-mesh-bounds";
import { type Draw, drawParts } from "./preview-occurrences";
import type { Occurrence } from "./source-parts";

export type ArrangeProposal = {
  readonly edits: readonly { readonly part: PartRef; readonly deltaMm: PointMm }[];
  readonly arranged: number;
  readonly unplaced: readonly { readonly part: PartRef; readonly name: string | null }[];
};
export type FillProposal = { readonly copies: ArrangeProposal["edits"]; readonly limited: boolean };

// Match the viewport body limit and bound the scan of transformed indexed vertices.
const MAX_LEAVES = 2_048;
const MAX_VERTEX_READS = 6_000_000;
type Scan = { leaves: number; vertices: number };

function scanLeaf({ body, bounds }: Draw, budget: Scan) {
  if (--budget.leaves < 0) return;
  if (bounds) return bounds;
  const { points, triangles } = body.geometry;
  budget.vertices -= triangles?.length ?? points.length / 3;
  if (budget.vertices < 0) return;
  return placedMeshBounds(body.geometry, body.transform ?? IDENTITY);
}

function boundsOf(part: Occurrence, budget: Scan) {
  if (!part.origin) return;
  let joined: Bounds | undefined;
  for (const draw of drawParts([part])) {
    const leaf = scanLeaf(draw, budget);
    if (!leaf?.every((point) => point.every(Number.isFinite))) return;
    joined = joined ? unionBounds(joined, leaf) : leaf;
  }
  return joined;
}

function entries(parts: Iterable<Occurrence>, keys: ReadonlySet<string>) {
  const budget: Scan = { leaves: MAX_LEAVES, vertices: MAX_VERTEX_READS };
  const all = [];
  for (const part of parts) {
    if (!part.printable) continue;
    const bounds = boundsOf(part, budget);
    if (!bounds) return;
    all.push({ bounds, part: part.ref, name: label(part.name), movable: keys.has(partKey(part.ref)) });
  }
  return all;
}

/** Read all occupied space from exact worker geometry, including locked and unselected parts. */
export function projectArrangement(
  parts: Iterable<Occurrence>,
  keys: readonly string[],
  volume: PrintVolume,
  incoming = false,
): ArrangeProposal | undefined {
  const all = entries(parts, new Set(keys));
  if (!all) return;
  const layout = arrangeBounds(all, volume, incoming);
  if (!layout) return;
  const edits = layout.placed.flatMap(({ part, at }) => {
    const entry = all[part];
    return entry && (at[0] !== 0 || at[1] !== 0) ? [{ part: entry.part, deltaMm: at }] : [];
  });
  const unplaced = layout.unplaced.flatMap((index) => {
    const entry = all[index];
    return entry ? [{ part: entry.part, name: entry.name }] : [];
  });
  return { edits, arranged: layout.placed.length, unplaced };
}

export function projectFill(
  parts: Iterable<Occurrence>,
  keys: readonly string[],
  volume: PrintVolume,
): FillProposal | undefined {
  const selected = new Set(keys);
  const all = entries(parts, selected);
  if (!selected.size || all?.filter(({ movable }) => movable).length !== selected.size) return;
  const { copies, limited } = fillBounds(all, volume, COPY_LIMIT);
  return {
    copies: copies.flatMap(({ part, deltaMm }) => {
      const entry = all[part];
      return entry ? [{ part: entry.part, deltaMm }] : [];
    }),
    limited,
  };
}
