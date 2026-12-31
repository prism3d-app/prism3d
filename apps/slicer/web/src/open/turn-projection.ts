import type { Bounds, Transform, ViewBody } from "@prism3d/shared/viewport";
import { IDENTITY, unionBounds } from "../../../../../shared/web/src/viewport/geometry";
import { orientPlacement } from "../placement/auto-orient";
import { estimateTurn, type TurnEstimate } from "../placement/auto-turn";
import { MAX_TURN_FACETS, turnFacetCount } from "../placement/turn-surface";
import type { PartRef } from "./part-membership";
import { partKey } from "./part-placements";
import { placedMeshBounds } from "./placed-mesh-bounds";
import { drawParts } from "./preview-occurrences";
import type { Occurrence } from "./source-parts";

export const MAX_TURN_PARTS = 64;
export type ProposedTurn = TurnEstimate & { readonly part: PartRef };
export type TurnProposal = {
  readonly edits: readonly ProposedTurn[];
  readonly unchanged: number;
  readonly unverified: number;
};
export type OrientProposal = {
  readonly edits: readonly { readonly part: PartRef; readonly correction: Transform }[];
  readonly unchanged: number;
  readonly unverified: number;
};

function boundsOf(bodies: readonly ViewBody[]) {
  let total: Bounds | undefined;
  for (const body of bodies) {
    const bounds = placedMeshBounds(body.geometry, body.transform ?? IDENTITY);
    if (!bounds?.every((point) => point.every(Number.isFinite))) return;
    total = total ? unionBounds(total, bounds) : bounds;
  }
  return total;
}

function* requestedParts(parts: Iterable<Occurrence>, wanted: Set<string>) {
  for (const part of parts) {
    if (wanted.delete(partKey(part.ref))) yield part;
    if (!wanted.size) return;
  }
}

type Scored<T> =
  | { readonly next: number; readonly kind: "edit"; readonly edit: T & { readonly part: PartRef } }
  | { readonly next: number; readonly kind: "unchanged" | "unverified" };

function scorePart<T extends { readonly correction: Transform }>(
  part: Occurrence,
  remaining: number,
  score: (bodies: readonly ViewBody[], bounds: Bounds) => T | null | undefined,
): Scored<T> {
  const bodies = part.printable && part.origin ? Array.from(drawParts([part]), ({ body }) => body) : [];
  const count = turnFacetCount(bodies);
  if (!count || count > remaining) return { next: remaining, kind: "unverified" };
  const bounds = boundsOf(bodies);
  const result = bounds && score(bodies, bounds);
  if (result) return { next: remaining - count, kind: "edit", edit: { part: part.ref, ...result } };
  return { next: remaining - count, kind: result === null ? "unchanged" : "unverified" };
}

function project<T extends { readonly correction: Transform }>(
  parts: Iterable<Occurrence>,
  keys: readonly string[],
  score: (bodies: readonly ViewBody[], bounds: Bounds) => T | null | undefined,
) {
  const wanted = new Set(keys);
  if (wanted.size !== keys.length || !wanted.size || wanted.size > MAX_TURN_PARTS) return;
  const edits: (T & { readonly part: PartRef })[] = [];
  let unchanged = 0;
  let unverified = 0;
  let remaining = MAX_TURN_FACETS;
  for (const part of requestedParts(parts, wanted)) {
    const scored = scorePart(part, remaining, score);
    remaining = scored.next;
    if (scored.kind === "edit") edits.push(scored.edit);
    else if (scored.kind === "unchanged") unchanged++;
    else unverified++;
  }
  return wanted.size ? undefined : { edits, unchanged, unverified };
}

/** Score from the worker's current projection; never send another copy of mesh bytes. */
export function projectTurns(parts: Iterable<Occurrence>, keys: readonly string[]): TurnProposal | undefined {
  return project(parts, keys, estimateTurn);
}

/** Same budget and refusal rules as Reduce supports, without returning a percentage. */
export function projectOrients(parts: Iterable<Occurrence>, keys: readonly string[]): OrientProposal | undefined {
  return project(parts, keys, (bodies, bounds) => {
    const correction = orientPlacement(bodies, bounds);
    return correction ? { correction } : correction;
  });
}
