import { chronological, type PrintDisplay, uncertainLimit } from "./chart-data";
import type { PrintGraph, Sample, Stats } from "./print-data";
import { instant } from "./print-wire";
import type { Archive, SessionGap } from "./recorded-data";

type Verified = Extract<Archive, { state: "verified" | "verified_partial" }>;
type Entry = Sample | SessionGap;

// Bound both SVG markers and accessible rows, even for a recording of hundreds of thousands of polls.
const PAGE_ROWS = 500;

export function archivePages(archive: Archive) {
  if (archive.state !== "verified" && archive.state !== "verified_partial") return 0;
  return Math.ceil((archive.observations.length + archive.session_gaps.length) / PAGE_ROWS);
}

function measuredStats({ observations, session_gaps }: Verified): Stats | null {
  // A known switch-off leaves exact measurements elsewhere. A limit or omission
  // within an interval cannot establish even that interval's extrema.
  if (session_gaps.some(uncertainLimit)) return null;
  let count = 0;
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (const sample of observations) {
    if (sample.quality !== "measured") continue;
    count++;
    min = Math.min(min, sample.value);
    max = Math.max(max, sample.value);
    sum += sample.value;
  }
  return count ? { count, min, max, mean: sum / count } : null;
}

function start(item: Entry) {
  return "at" in item ? item.at : item.from;
}

function bounds(archive: Verified, entries: readonly Entry[], offset: number) {
  const first = entries[offset];
  const next = entries[offset + PAGE_ROWS];
  const from = offset && first ? start(first) : archive.from;
  const to = next ? start(next) : archive.to;
  // Ties can fill an entire page. Keep the real job bounds rather than inventing an end.
  return instant(from) < instant(to) ? { from, to } : { from: archive.from, to: archive.to };
}

export interface ArchivePage extends PrintDisplay, Pick<PrintGraph, "latest" | "stats"> {
  readonly partial: boolean;
  readonly total: number;
  readonly offset: number;
}

function project(archive: Verified) {
  const rows = chronological([...archive.session_gaps, ...archive.observations]);
  let latest: Sample | null = null;
  let limitedUntil = instant(archive.from);
  const entries = rows.map(({ item, at }) => {
    if ("reason" in item) {
      const end = instant(item.to);
      if (end > limitedUntil) limitedUntil = end;
      return item;
    }
    latest = item;
    // Session limitations can overlap observations and one another. Keep the
    // readings but don't imply continuity, including on the next page.
    return at < limitedUntil ? { ...item, isolated: true } : item;
  });
  const stats = measuredStats(archive);
  const pages: ArchivePage[] = [];
  for (let offset = 0; offset < entries.length; offset += PAGE_ROWS) {
    const page = entries.slice(offset, offset + PAGE_ROWS);
    pages.push({
      ...bounds(archive, entries, offset),
      unit: archive.unit,
      points: page.filter((item) => "at" in item),
      gaps: page.filter((item) => "reason" in item),
      partial: archive.state === "verified_partial",
      latest,
      stats,
      offset,
      total: entries.length,
    });
  }
  return pages;
}

// Reuse the immutable answer's ordering, statistics and page identity on pointer
// moves. A new authorized answer never looks up an earlier job or channel.
const projections = new WeakMap<Verified, readonly ArchivePage[]>();

export function archivePage(archive: Verified, page: number) {
  let pages = projections.get(archive);
  if (!pages) {
    pages = project(archive);
    projections.set(archive, pages);
  }
  return pages[page];
}
