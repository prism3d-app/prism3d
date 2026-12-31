import type { Bounds, ViewBody } from "@prism3d/shared/viewport";
import { IDENTITY, unionBounds } from "../../../../../shared/web/src/viewport/geometry";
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

function* checkedParts(parts: Iterable<Occurrence>) {
  let remaining = MAX_TURN_FACETS;
  for (const part of parts) {
    const bodies = part.printable && part.origin ? Array.from(drawParts([part]), ({ body }) => body) : [];
    const count = turnFacetCount(bodies);
    if (!count || count > remaining) {
      yield { part, turn: undefined };
      continue;
    }
    remaining -= count;
    const bounds = boundsOf(bodies);
    yield { part, turn: bounds && estimateTurn(bodies, bounds) };
  }
}

/** Score from the worker's current projection; never send another copy of mesh bytes. */
export function projectTurns(parts: Iterable<Occurrence>, keys: readonly string[]): TurnProposal | undefined {
  const wanted = new Set(keys);
  if (wanted.size !== keys.length || !wanted.size || wanted.size > MAX_TURN_PARTS) return;
  const edits: ProposedTurn[] = [];
  let unchanged = 0;
  let unverified = 0;
  for (const { part, turn } of checkedParts(requestedParts(parts, wanted))) {
    if (turn) edits.push({ part: part.ref, ...turn });
    else if (turn === null) unchanged++;
    else unverified++;
  }
  return wanted.size ? undefined : { edits, unchanged, unverified };
}
