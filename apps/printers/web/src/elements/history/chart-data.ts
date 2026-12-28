import type { HistoryUnit, Point } from "./history-data";
import type { Gap, PrintGraph, PrintPoint } from "./print-data";
import { instant } from "./print-wire";
import type { SessionGap } from "./recorded-data";

/** Three or four round ticks that cover every reading and target. A flat line still gets a span. */
export function ticks(values: readonly number[], percent: boolean): number[] {
  if (percent || values.length === 0) return [0, 50, 100];
  let low = Math.min(...values);
  let high = Math.max(...values);
  if (high - low < 10) {
    low -= 5;
    high += 5;
  }
  const raw = (high - low) / 3;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  // The first round step that covers the span in three segments, even after rounding out.
  const covers = (each: number) => Math.ceil(high / each) * each - Math.floor(low / each) * each <= 3 * each + 1e-9;
  const step =
    [1, 2, 2.5, 5, 10, 20].map((each) => each * magnitude).find((each) => each >= raw && covers(each)) ??
    20 * magnitude;
  const first = Math.floor(low / step) * step;
  const last = Math.ceil(high / step) * step;
  const list: number[] = [];
  for (let tick = first; tick <= last + step / 1000; tick += step) list.push(Math.round(tick * 100) / 100);
  return list;
}

/** "19:07": the hour and minute in the viewer's time zone. */
function clock(seconds: number) {
  const date = new Date(seconds * 1000);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const DAY = 24 * 60 * 60;

/** A time on the axis: time for a day or less, day and time for two days, just the day for longer. */
export function tick(seconds: number, span: number) {
  if (span <= DAY) return clock(seconds);
  const day = DAYS[new Date(seconds * 1000).getDay()] ?? "";
  return span <= 2 * DAY ? `${day} ${clock(seconds)}` : day;
}

/** A sample's time, with its day once the graph covers more than a day. */
export function stamp(seconds: number, span: number) {
  return span <= DAY ? clock(seconds) : `${DAYS[new Date(seconds * 1000).getDay()]} ${clock(seconds)}`;
}

/** A gap is bounded by readings, or by the range end if the readings did not start again. */
export function gaps(points: readonly Point[], to: number): [number, number][] {
  const out: [number, number][] = [];
  points.forEach((point, index) => {
    const before = points[index - 1];
    const after = points[index + 1];
    const end = after ? after.value != null && after.at : to;
    if (point.value == null && before?.value != null && end !== false) out.push([before.at, end]);
  });
  return out;
}

export type ReadingPoint = Point & { readonly value: number };

export interface Series {
  readonly kind: "device" | "print";
  readonly from: number;
  readonly to: number;
  readonly origin: number;
  readonly unit: HistoryUnit;
  readonly bands: readonly [number, number][];
  readonly readings: readonly ReadingPoint[][];
  readonly means: readonly { readonly from: number; readonly to: number; readonly value: number }[];
  readonly hover:
    | { readonly at: number; readonly value: number; readonly time: string; readonly reading: string }
    | undefined;
}

export function hasReading(point: Point): point is ReadingPoint {
  return point.value !== null;
}

/** Split the plot into uninterrupted runs of readings. */
export function runs(points: readonly Point[]): ReadingPoint[][] {
  const out: ReadingPoint[][] = [];
  let run: ReadingPoint[] = [];
  for (const point of points) {
    if (hasReading(point)) run.push(point);
    else if (run.length > 0) {
      out.push(run);
      run = [];
    }
  }
  if (run.length > 0) out.push(run);
  return out;
}

export function nearestReading<T extends ReadingPoint>(points: readonly T[], at: number): T | undefined {
  let best: T | undefined;
  for (const point of points) {
    if (!best || Math.abs(point.at - at) < Math.abs(best.at - at)) best = point;
  }
  return best;
}

export function sampleValue(value: number, unit: HistoryUnit) {
  return unit === "%" ? `${Math.round(value)}%` : `${Math.round(value * 10) / 10}°`;
}

type Scale = (value: number) => number;

/** Target and fan steps hold each value until the next one, as a setting does. */
export function trace(run: readonly ReadingPoint[], x: Scale, y: Scale, step: boolean) {
  return run
    .map(({ at, value }, index) => {
      if (index === 0) return `M${x(at)},${y(value)}`;
      return step ? `H${x(at)}V${y(value)}` : `L${x(at)},${y(value)}`;
    })
    .join("");
}

export function fractionalSeconds(utc: string) {
  return utc.match(/\.\d+/)?.[0] ?? "";
}

export type DisplayGap = Gap | SessionGap;
type DisplayPoint = PrintPoint & { readonly isolated?: boolean };

export interface PrintDisplay extends Pick<PrintGraph, "from" | "to" | "unit"> {
  readonly points: readonly DisplayPoint[];
  readonly gaps: readonly DisplayGap[];
  // Gaps from earlier archive pages affect coverage, not this page's table rows.
  readonly continuingGaps?: readonly SessionGap[];
}

/** Sort a copy before paging or converting to plot coordinates. Tied samples
 * retain delivery order, with any gap starting there first. */
export function chronological<T extends DisplayPoint | DisplayGap>(items: readonly T[]) {
  return items
    .map((item) => ({ item, at: instant("at" in item ? item.at : item.from) }))
    .sort((a, b) => Number(a.at - b.at));
}

export function timeline(graph: PrintDisplay) {
  // Subtract the whole-second origin before converting to floating point, so
  // even a sub-millisecond range can use the full plot width.
  const origin = Math.floor(Date.parse(graph.from) / 1000);
  const zero = BigInt(origin) * 1_000_000_000n;
  const offset = (at: bigint) => Number(at - zero) / 1e9;
  const from = offset(instant(graph.from));
  const to = offset(instant(graph.to));
  const bands: [number, number][] = [];
  function shade(gap: DisplayGap, start: number, end: number) {
    if (uncertainLimit(gap)) return;
    const left = Math.max(from, start);
    const right = Math.min(to, end);
    if (left < right) bands.push([left, right]);
  }
  for (const gap of graph.continuingGaps ?? []) shade(gap, offset(instant(gap.from)), offset(instant(gap.to)));
  const rows = chronological([...graph.gaps, ...graph.points]).map(({ item, at }) => {
    const start = offset(at);
    const end = "at" in item ? start : offset(instant(item.to));
    if ("reason" in item) shade(item, start, end);
    return { item, from: start, to: end };
  });
  return { origin, from, to, rows, bands };
}

interface SampleMarker extends ReadingPoint {
  readonly item: Extract<PrintPoint, { value: number }>;
}

// These session-wide limits do not locate the missing readings inside the interval.
export function uncertainLimit({ reason }: DisplayGap) {
  return reason === "capacity" || reason === "interrupted" || reason === "sampled";
}

function isSampleReading(item: DisplayPoint | DisplayGap) {
  return "quality" in item && item.quality !== "unavailable";
}

function startsRun(run: readonly SampleMarker[], item: DisplayPoint) {
  return !run.length || item.break_before || item.isolated;
}

/** Means describe intervals, not samples at either boundary. Neither the mean
 * nor its last target extends an exact reading or setting into the interval. */
export function printSeries({ rows, from, to, origin, bands }: ReturnType<typeof timeline>) {
  const means: { from: number; to: number; value: number; item: Extract<PrintPoint, { from: string }> }[] = [];
  const readings: SampleMarker[][] = [];
  let run: SampleMarker[] = [];
  for (const row of rows) {
    const { item } = row;
    if (isSampleReading(item)) {
      if (startsRun(run, item)) {
        run = [];
        readings.push(run);
      }
      run.push({ at: row.from, value: item.value, target: item.target, item });
      if (item.isolated) run = [];
      continue;
    }
    run = [];
    if ("stats" in item) means.push({ from: row.from, to: row.to, value: item.stats.mean, item });
  }
  return { origin, from, to, bands, means, readings };
}

function covers(run: readonly ReadingPoint[], at: number) {
  const first = run[0];
  const last = run.at(-1);
  return first && last && at >= first.at && at <= last.at;
}

/** Never snap across an interruption, or beyond either end of the recorded series. */
export function printHover(series: ReturnType<typeof printSeries>, pointer: number | undefined) {
  if (pointer === undefined) return undefined;
  const at = series.from + pointer * (series.to - series.from);
  if (series.bands.some(([from, to]) => at >= from && at < to)) return undefined;
  const mean = series.means.find(({ from, to }) => at >= from && at < to);
  if (mean) return { at, value: mean.value, item: mean.item };
  const covering = series.readings.find((run) => covers(run, at));
  return covering && nearestReading(covering, at);
}
