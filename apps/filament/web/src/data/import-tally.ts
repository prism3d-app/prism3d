// The counts the import's last step shows, as the person's choices so far leave them. Nothing
// here renders.

import { counted } from "./format";
import { createdName, type Draft, type ImportFilament, type Preview, placeChoice } from "./import";

export type Tile = { label: string; count: number; detail: string };

/**
 * Spools the import adds: the file's, less those already here, likely duplicates unticked, those
 * of filaments chosen not to import and, when left out, the used-up ones, each spool left out once.
 */
export function importing(preview: Preview, draft: Pick<Draft, "usedUp" | "skip" | "filaments">): number {
  const here = preview.already_here.map((spool) => spool.source_id);
  const usedUp = draft.usedUp ? [] : preview.file.used_up_ids;
  return preview.file.spools - new Set([...here, ...usedUp, ...skippedStock(preview, draft)]).size;
}

function skippedStock(preview: Preview, draft: Pick<Draft, "skip" | "filaments">) {
  const unwanted = preview.filaments
    .filter((filament) => draft.filaments[filament.key] === "skip")
    .flatMap((filament) => filament.source_ids);
  return new Set([...draft.skip, ...unwanted]);
}

/** The likely duplicates the import would add: used-up ones only when used-up spools come in. */
export const duplicatesShown = (preview: Preview, draft: Pick<Draft, "usedUp">) =>
  preview.likely_duplicates.filter(
    (duplicate) => draft.usedUp || !preview.file.used_up_ids.includes(duplicate.source_id),
  );

/** Whether a filament comes in as a catalog color: matched by the file, or a color chosen for it. */
function matched(filament: ImportFilament, draft: Draft): boolean {
  const chosen = draft.filaments[filament.key];
  return filament.match.kind === "matched" || (chosen !== undefined && chosen !== "custom");
}

const spools = (filaments: ImportFilament[]) => filaments.reduce((sum, filament) => sum + filament.spools, 0);

/** Used-up and already imported stock aren't in the server's Places preview. */
export function stockLocations(preview: Preview, draft: Draft) {
  const skip = skippedStock(preview, draft);
  return preview.places.locations.flatMap((location) => {
    const source_ids = location.source_ids.filter((id) => !skip.has(id));
    return source_ids.length ? [{ ...location, source_ids }] : [];
  });
}

/** Only locations with stock still coming in count toward the review. */
export function placeCounts(preview: Preview, draft: Draft) {
  const locations = stockLocations(preview, draft).filter((location) => location.kind !== "on_printer");
  const shelves = locations.flatMap((location) => {
    const name = createdName(location, placeChoice(location, draft.places));
    // Match the server's case- and space-insensitive grouping, including for renamed shelves.
    return name === null ? [] : [[...name.replace(/\p{White_Space}/gu, "")].map((c) => c.toLowerCase()).join("")];
  });
  return {
    count: locations.length,
    close: locations.filter((location) => location.kind === "close").length,
    creating: new Set(shelves).size,
  };
}

/** Step 4's tiles: filaments matched and to match, places, and spools already here. */
export function tiles(preview: Preview, draft: Draft): Tile[] {
  const wanted = preview.filaments.filter((filament) => draft.filaments[filament.key] !== "skip");
  const catalog = wanted.filter((filament) => matched(filament, draft));
  const other = wanted.filter((filament) => !matched(filament, draft));
  const places = placeCounts(preview, draft);
  const here = preview.summary.already_here;
  return [
    { label: "Matched to the catalog", count: catalog.length, detail: counted(spools(catalog), "spool", "spools") },
    { label: "Filaments to match", count: other.length, detail: counted(spools(other), "spool", "spools") },
    { label: "Places", count: places.count, detail: `${places.close} to check · ${places.creating} to create` },
    { label: "Already here", count: here, detail: `${here === 1 ? "spool" : "spools"} · skipped` },
  ];
}
