import type { Transform } from "@prism3d/shared/viewport";
import type { Plate } from "./editor-document";
import type { PlanCopy } from "./editor-part-plans";
import { containsPart, type PartMembership, type PartRef } from "./part-membership";
import { type PartPlacement, partKey, replacePlacements } from "./part-placements";

export interface CopyRequest {
  /** The source occurrence may itself be a copy. New occurrences point straight to its immutable geometry. */
  readonly part: PartRef;
  /** One placement after the immutable source placement, per requested copy. */
  readonly placements: readonly Transform[];
}

// Keep copying bounded independently of the source parser and viewport budgets.
export const COPY_LIMIT = 100;

function selected(plate: Plate, requests: readonly CopyRequest[]) {
  let count = 0;
  const sources = new Set<string>();
  for (const { part, placements } of requests) {
    const key = partKey(part);
    if (sources.has(key) || !containsPart(plate, part)) return 0;
    sources.add(key);
    count += placements.length;
  }
  return count;
}

export function copyMembership(plate: Plate, requests: readonly CopyRequest[], firstCopy: number) {
  const count = selected(plate, requests);
  if (!count || count > COPY_LIMIT || !Number.isSafeInteger(firstCopy + count)) return;
  const copies: PartPlacement[] = [];
  const planCopies: PlanCopy[] = [];
  for (const { part, placements } of requests) {
    for (const transform of placements) {
      const ref = { ...part, copy: firstCopy++ };
      copies.push({ part: ref, transform });
      planCopies.push({ from: part, to: ref });
    }
  }
  const refs = copies.map(({ part }) => part);
  const placements = replacePlacements(plate.membership.placements, copies);
  const membership: PartMembership = {
    ...plate.membership,
    added: [...plate.membership.added, ...refs],
    ...(placements && { placements }),
  };
  return { membership, refs, planCopies, nextCopy: firstCopy };
}
