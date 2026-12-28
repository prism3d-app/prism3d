import { number, record, text } from "../../fleet-data/wire";
import type { Channel, Gap, PrintGraph, PrintPoint, PrintSelection, Sample, Stats } from "./print-data";

// Machines bounds the directory and display independently. Observations bounds the underlying input count.
const MAX_CHANNELS = 256;
const MAX_CAPTION_CHARS = 128;
const MAX_DISPLAY_ITEMS = 360;
const MAX_INPUTS = 16_384;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const RFC3339 = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export class PrintReadError extends Error {
  constructor(readonly kind: "denied" | "changed" | "budget" | "invalid" | "request") {
    super(kind);
  }
}

function valid(condition: boolean): asserts condition {
  if (!condition) throw new PrintReadError("invalid");
}

// Date alone normalizes impossible calendar dates and loses the one-nanosecond end of a display mean.
function instant(value: string): bigint {
  const match = RFC3339.exec(value);
  valid(match !== null);
  const [, local, fraction = "", zone] = match;
  const ms = Date.parse(`${local}${zone}`);
  valid(number(ms) && new Date(`${local}Z`).toISOString() === `${local}.000Z`);
  return BigInt(ms) * 1_000_000n + BigInt(fraction.padEnd(9, "0"));
}

function caption(value: unknown): value is string | null {
  if (value === null) return true;
  if (!text(value) || !value.trim() || /\p{Cc}/u.test(value)) return false;
  return Array.from(value).length <= MAX_CAPTION_CHARS;
}

type ChannelKey = Pick<Channel, "id" | "capability">;

function key(value: unknown): value is ChannelKey {
  if (!record(value)) return false;
  const { id, capability } = value;
  return text(id) && UUID.test(id) && (capability === "temperature" || capability === "fan_speed");
}

export function hasChannel(channels: readonly Channel[], selected: ChannelKey) {
  return channels.some(({ id, capability }) => id === selected.id && capability === selected.capability);
}

function directory(value: unknown): value is Channel[] {
  if (!Array.isArray(value) || value.length > MAX_CHANNELS) return false;
  const seen = new Set<string>();
  for (const channel of value) {
    if (!record(channel) || !caption(channel["label"]) || !key(channel)) return false;
    const pair = `${channel.capability}:${channel.id}`;
    if (seen.has(pair)) return false;
    seen.add(pair);
  }
  return true;
}

function opening(value: Record<string, unknown>) {
  const { started_at, recorded, recorded_at, threshold } = value;
  valid(value["ended_at"] === null && value["outcome"] === null && text(started_at));
  const start = instant(started_at);
  valid(threshold === "acceptance" || threshold === "first_flow" || threshold === "completion");
  valid(typeof recorded === "boolean");
  if (recorded) {
    valid(text(recorded_at));
    valid(threshold !== "completion");
    const at = instant(recorded_at);
    valid(threshold === "acceptance" ? at === start : at >= start);
  } else {
    valid(recorded_at === null && threshold !== "acceptance");
  }
  return { started_at, recorded, threshold } as const;
}

function preferredChannel(value: Record<string, unknown>, channels: readonly Channel[]) {
  const preferred = value["preferred"] ?? null;
  valid(preferred === null || (key(preferred) && hasChannel(channels, preferred)));
  return preferred;
}

export function readSelection(value: unknown, printerId: string): PrintSelection {
  valid(record(value));
  const { job_id, printer_id, name, printer_name, channels } = value;
  valid(printer_id === printerId && printerId.length > 0 && text(job_id) && UUID.test(job_id));
  valid(caption(name) && caption(printer_name) && directory(channels));
  valid(name === null || !/[/\\]/.test(name));
  return {
    printer_id,
    job_id,
    printer_name,
    name,
    ...opening(value),
    channels,
    preferred: preferredChannel(value, channels),
  };
}

function resolution(value: unknown): value is number | null {
  return value === null || (number(value) && value > 0);
}

function stats(value: unknown): value is Stats {
  if (!record(value)) return false;
  const { count, mean, min, max } = value;
  if (!validCount(count)) return false;
  return number(mean) && number(min) && number(max) && min <= mean && mean <= max;
}

function validCount(count: unknown) {
  return number(count) && Number.isInteger(count) && count >= 1 && count <= MAX_INPUTS;
}

function optionalTarget(target: unknown) {
  return target === null || number(target);
}

function sample(value: unknown): value is Sample {
  if (!record(value) || !text(value["at"])) return false;
  if (["from", "to", "stats", "last_target", "resolution_seconds"].some((field) => field in value)) return false;
  const { quality, target } = value;
  if (quality === "unavailable") return !("value" in value || "target" in value);
  return numericSample(quality, value["value"], target);
}

function numericSample(quality: unknown, value: unknown, target: unknown) {
  return (quality === "measured" || quality === "estimated") && number(value) && optionalTarget(target);
}

function mean(value: Record<string, unknown>) {
  const { from, to, last_target, resolution_seconds } = value;
  if (["quality", "value", "target"].some((field) => field in value)) return false;
  return (
    text(from) && text(to) && stats(value["stats"]) && optionalTarget(last_target) && resolution(resolution_seconds)
  );
}

function point(value: unknown): value is PrintPoint {
  if (!record(value)) return false;
  const { break_before } = value;
  if (break_before !== undefined && typeof break_before !== "boolean") return false;
  return "at" in value ? sample(value) : mean(value);
}

function gap(value: unknown): value is Gap {
  if (!record(value) || "at" in value) return false;
  const { from, to, reason } = value;
  return (
    text(from) &&
    text(to) &&
    (reason === "outage" || reason === "not_captured" || reason === "expired" || reason === "unknown")
  );
}

// Samples can tie in acceptance order. A mean or gap occupies its whole half-open span.
function ordered(rows: readonly (PrintPoint | Gap)[], start: bigint, end: bigint) {
  let next = start;
  for (const row of rows) {
    if ("at" in row) {
      const at = instant(row.at);
      valid(next <= at && at < end);
      next = at;
    } else {
      const from = instant(row.from);
      const to = instant(row.to);
      valid(next <= from && from < to && to <= end);
      next = to;
    }
  }
}

function display(value: Record<string, unknown>, start: bigint, end: bigint) {
  const { stats: summary, resolution_seconds, points, gaps } = value;
  valid(Array.isArray(points) && Array.isArray(gaps) && points.length + gaps.length <= MAX_DISPLAY_ITEMS);
  valid(points.every(point) && gaps.every(gap));
  ordered(points, start, end);
  ordered(gaps, start, end);
  const measured = points.some((row) => !("at" in row) || row.quality === "measured");
  valid(measured === (summary !== null));
  valid(resolution(resolution_seconds) && (summary === null || stats(summary)));
  return { stats: summary, resolution_seconds, points, gaps };
}

function lastSample(value: Record<string, unknown>, start: bigint, end: bigint, empty: boolean) {
  const { latest, age_seconds } = value;
  valid(latest === null || sample(latest));
  valid(age_seconds === null || (number(age_seconds) && age_seconds >= 0));
  valid((latest === null) === (age_seconds === null) && (latest === null) === empty);
  if (latest !== null) {
    const at = instant(latest.at);
    valid(start <= at && at < end);
  }
  return { latest, age_seconds };
}

function scope(value: Record<string, unknown>, print: PrintSelection, selected: Channel) {
  const { printer_id, job_id, channel } = value;
  const { capability } = selected;
  const unit = capability === "temperature" ? "celsius" : "percent";
  valid(printer_id === print.printer_id && job_id === print.job_id);
  valid(channel === selected.id && value["capability"] === capability && value["unit"] === unit);
  return { printer_id, job_id, channel, capability, unit } as const;
}

export function readGraph(value: unknown, print: PrintSelection, selected: Channel): PrintGraph {
  valid(record(value));
  const identity = scope(value, print, selected);
  const { from, to, as_of } = value;
  valid(text(from) && text(to) && text(as_of));
  const start = instant(from);
  const end = instant(to);
  valid(start === instant(print.started_at) && start < end && end === instant(as_of));
  const series = display(value, start, end);
  return { ...identity, from, to, as_of, ...series, ...lastSample(value, start, end, series.points.length === 0) };
}
