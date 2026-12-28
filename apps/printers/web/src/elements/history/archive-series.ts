import { chronological, type PrintDisplay, uncertainLimit } from "./chart-data";
import type { PrintGraph, Sample, Stats } from "./print-data";
import { instant } from "./print-wire";
import type { Archive, SessionGap } from "./recorded-data";

type Verified = Extract<Archive, { state: "verified" | "verified_partial" }>;
type Entry = Sample | SessionGap;
type Row = ReturnType<typeof chronological<Entry>>[number];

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

function bounds(archive: Verified, rows: readonly Row[], offset: number) {
  const first = rows[offset];
  const next = rows[offset + PAGE_ROWS];
  const from = offset && first ? start(first.item) : archive.from;
  const to = next ? start(next.item) : archive.to;
  // Ties can fill an entire page. Keep the real job bounds rather than inventing an end.
  return instant(from) < instant(to) ? { from, to } : { from: archive.from, to: archive.to };
}

export interface ArchivePage extends PrintDisplay, Pick<PrintGraph, "latest" | "stats"> {
  readonly partial: boolean;
  readonly total: number;
  readonly offset: number;
}

// All earlier gaps still open at a page boundary overlap there. The furthest
// end per reason covers their union on this page without repeating table rows.
type OpenGaps = Map<SessionGap["reason"], { readonly gap: SessionGap; readonly end: bigint }>;

function insideGap(open: OpenGaps, at: bigint) {
  for (const { end } of open.values()) {
    if (at < end) return true;
  }
  return false;
}

function pageRows(rows: readonly Row[], open: OpenGaps) {
  const points: PrintDisplay["points"][number][] = [];
  const gaps: SessionGap[] = [];
  const first = rows[0];
  const continuingGaps = [...open.values()].filter(({ end }) => first && first.at < end).map(({ gap }) => gap);
  for (const { item, at } of rows) {
    if ("at" in item) {
      points.push(insideGap(open, at) ? { ...item, isolated: true } : item);
      continue;
    }
    gaps.push(item);
    const end = instant(item.to);
    const previous = open.get(item.reason);
    if (!previous || previous.end < end) open.set(item.reason, { gap: item, end });
  }
  return { points, gaps, continuingGaps };
}

function project(archive: Verified) {
  const rows = chronological([...archive.session_gaps, ...archive.observations]);
  const last = rows.findLast(({ item }) => "at" in item)?.item;
  const latest = last && "at" in last ? last : null;
  const stats = measuredStats(archive);
  const pages: ArchivePage[] = [];
  const open: OpenGaps = new Map();
  for (let offset = 0; offset < rows.length; offset += PAGE_ROWS) {
    pages.push({
      ...bounds(archive, rows, offset),
      ...pageRows(rows.slice(offset, offset + PAGE_ROWS), open),
      unit: archive.unit,
      partial: archive.state === "verified_partial",
      latest,
      stats,
      offset,
      total: rows.length,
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
