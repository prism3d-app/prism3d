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

export function valid(condition: boolean): asserts condition {
  if (!condition) throw new PrintReadError("invalid");
}

function only(value: Record<string, unknown>, ...fields: string[]) {
  return Object.keys(value).every((field) => fields.includes(field));
}

// Date alone normalizes impossible calendar dates and loses the one-nanosecond end of a display mean.
export function instant(value: string): bigint {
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

function qualification(value: Record<string, unknown>, start: bigint) {
  const { recorded_at, threshold, ended_at, outcome } = value;
  valid(text(recorded_at));
  const at = instant(recorded_at);
  // A delayed first-flow report can qualify an already closed job.
  valid(at >= start);
  if (threshold === "acceptance") valid(at === start);
  if (threshold === "completion") valid(outcome === "succeeded" && text(ended_at) && at === instant(ended_at));
  return recorded_at;
}

function identity(value: Record<string, unknown>) {
  const { printer_id, job_id, printer_name, name } = value;
  valid(text(printer_id) && caption(printer_id) && printer_id !== "." && printer_id !== "..");
  valid(text(job_id) && UUID.test(job_id));
  valid(caption(name) && caption(printer_name));
  valid(name === null || !/[/\\]/.test(name));
  return { printer_id, job_id, printer_name, name };
}

export function readOpening(value: Record<string, unknown>) {
  const { started_at, recorded, recorded_at, threshold } = value;
  valid(text(started_at));
  const start = instant(started_at);
  valid(threshold === "acceptance" || threshold === "first_flow" || threshold === "completion");
  valid(typeof recorded === "boolean");
  if (!recorded) valid(recorded_at === null && threshold !== "acceptance");
  const at = recorded ? qualification(value, start) : null;
  return { ...identity(value), started_at, threshold, recorded_at: at } as const;
}

export function readChannels(value: Record<string, unknown>) {
  const { channels } = value;
  valid(directory(channels));
  const preferred = value["preferred"] ?? null;
  valid(preferred === null || (key(preferred) && hasChannel(channels, preferred)));
  return {
    channels: channels.map(({ id, capability, label }) => ({ id, capability, label })),
    preferred: preferred && { id: preferred.id, capability: preferred.capability },
  };
}

export function readSelection(value: unknown, printerId: string): PrintSelection {
  valid(record(value));
  valid(value["printer_id"] === printerId && value["ended_at"] === null && value["outcome"] === null);
  const { recorded_at, ...opening } = readOpening(value);
  return { ...opening, recorded: recorded_at !== null, ...readChannels(value) };
}

function resolution(value: unknown): value is number | null {
  return value === null || (number(value) && value > 0);
}

function stats(value: unknown): value is Stats {
  if (!record(value) || !only(value, "count", "mean", "min", "max")) return false;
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

export function sample(value: unknown): value is Sample {
  if (!record(value) || !text(value["at"])) return false;
  if (!only(value, "at", "quality", "value", "target")) return false;
  const { quality, target } = value;
  if (quality === "unavailable") return !("value" in value || "target" in value);
  return numericSample(quality, value["value"], target);
}

function numericSample(quality: unknown, value: unknown, target: unknown) {
  return (quality === "measured" || quality === "estimated") && number(value) && optionalTarget(target);
}

function mean(value: Record<string, unknown>) {
  const { from, to, last_target, resolution_seconds } = value;
  if (!only(value, "from", "to", "stats", "last_target", "resolution_seconds")) return false;
  return (
    text(from) && text(to) && stats(value["stats"]) && optionalTarget(last_target) && resolution(resolution_seconds)
  );
}

function point(value: unknown): value is PrintPoint {
  if (!record(value)) return false;
  const { break_before, ...data } = value;
  if (break_before !== undefined && typeof break_before !== "boolean") return false;
  return "at" in data ? sample(data) : mean(data);
}

function gap(value: unknown): value is Gap {
  if (!record(value) || !only(value, "from", "to", "reason")) return false;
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

export function readScope(value: Record<string, unknown>, print: PrintSelection, selected: Channel) {
  const { printer_id, job_id, channel, from, to } = value;
  const { capability } = selected;
  const unit = capability === "temperature" ? "celsius" : "percent";
  valid(printer_id === print.printer_id && job_id === print.job_id);
  valid(channel === selected.id && value["capability"] === capability && value["unit"] === unit);
  valid(text(from) && text(to));
  const start = instant(from);
  const end = instant(to);
  valid(start === instant(print.started_at) && start < end);
  return { scope: { printer_id, job_id, channel, capability, unit, from, to }, start, end } as const;
}

export function readGraph(
  value: unknown,
  print: PrintSelection,
  selected: Channel,
  endedAt?: string | null,
): PrintGraph {
  valid(record(value));
  const { scope, start, end } = readScope(value, print, selected);
  const { as_of } = value;
  valid(text(as_of));
  const now = instant(as_of);
  // An active recorded job can close between selection and graph. Reopen that job, never current.
  if (endedAt === null && end < now) throw new PrintReadError("changed");
  valid(end <= now && end === (endedAt ? instant(endedAt) : now));
  const series = display(value, start, end);
  return { ...scope, as_of, ...series, ...lastSample(value, start, end, series.points.length === 0) };
}
