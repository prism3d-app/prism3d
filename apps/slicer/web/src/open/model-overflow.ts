import { IDENTITY } from "../../../../../shared/web/src/viewport/geometry";
import type { ArrangeProposal } from "./arrange-projection";
import type { EditorDocument, EditorPlateId, Plate } from "./editor-document";
import type { PartRef } from "./part-membership";
import { type PartPlacement, partKey } from "./part-placements";

type Destination = { readonly plate: EditorPlateId | null; apply(): EditorPlateId | undefined };
export type OverflowOffers =
  | { readonly status: "ready"; readonly existing: Destination | undefined; readonly fresh: Destination }
  | { readonly status: "unavailable" | "no-fit" };
type Stage = ReturnType<EditorDocument["beginTransfer"]>;
type Read = (plate: Plate, keys: readonly string[]) => Promise<ArrangeProposal | undefined>;

function translated(target: Plate, { edits }: ArrangeProposal): PartPlacement[] {
  const existing = new Map(target.membership.placements?.map(({ part, transform }) => [partKey(part), transform]));
  return edits.map(({ part, deltaMm: [x, y] }) => {
    const [a, b, c, [left, front, z]] = existing.get(partKey(part)) ?? IDENTITY;
    return { part, transform: [a, b, c, [left + x, front + y, z]] };
  });
}

async function checkDestination(
  stage: Stage,
  plate: EditorPlateId | null,
  keys: readonly string[],
  read: Read,
  current: () => boolean,
) {
  if (!current()) return;
  const staged = stage(plate);
  if (!staged) return;
  const proposal = await read(staged.target, keys);
  if (!current() || !proposal) return;
  if (proposal.arranged !== keys.length || proposal.unplaced.length) return "no-fit" as const;
  const placements = translated(staged.target, proposal);
  return { plate, apply: () => (current() ? staged.apply(placements) : undefined) };
}

async function firstFit(
  candidates: readonly EditorPlateId[],
  check: (plate: EditorPlateId) => ReturnType<typeof checkDestination>,
  current: () => boolean,
): Promise<Destination | undefined> {
  for (const plate of candidates) {
    if (!current()) return;
    const fit = await check(plate);
    if (fit && fit !== "no-fit") return fit;
  }
  return undefined;
}

/** Only offer destinations where the same packer placed every incoming occurrence.
 * No membership or allocation is published before the reviewed move is confirmed. */
export async function overflowOffers(
  document: EditorDocument,
  from: EditorPlateId,
  parts: readonly PartRef[],
  candidates: readonly EditorPlateId[],
  cancel: AbortSignal,
  read: Read,
): Promise<OverflowOffers> {
  const stamp = document.editStamp;
  const current = () => !cancel.aborted && stamp === document.editStamp;
  const stage = document.beginTransfer(from, parts);
  const keys = parts.map(partKey);
  const check = (plate: EditorPlateId | null) => checkDestination(stage, plate, keys, read, current);
  const fresh = await check(null);
  if (!fresh) return { status: "unavailable" };
  if (fresh === "no-fit") return { status: fresh };
  const existing = await firstFit(candidates, check, current);
  return current() ? { status: "ready", fresh, existing } : { status: "unavailable" };
}
