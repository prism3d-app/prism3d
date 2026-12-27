import { listOf, record } from "../sign-in/session";
import type { Edit, ProfileId } from "./api";
import { type Device, device, deviceKey, type Series, series, seriesKey } from "./channels";
import { label, MAX_SECONDS } from "./sampling";

export interface RetentionOptions {
  readonly max_tiers: number;
  readonly max_graph_seconds: number;
  readonly max_pre_event_seconds: number;
  readonly max_records: number;
}

type Target = "workshop" | { readonly profile: ProfileId } | { readonly device: Device } | { readonly series: Series };

interface Tier {
  readonly after_seconds: number;
  readonly bucket_seconds: number;
}

export interface Graph {
  readonly tiers: readonly Tier[];
  readonly retain_seconds: number | null;
}

export interface BufferBounds {
  readonly seconds: number;
  readonly max_records: number;
}

export type RetentionRule = { readonly target: Target } & (
  | { readonly graph: Graph; readonly pre_event?: BufferBounds }
  | { readonly graph?: Graph; readonly pre_event: BufferBounds }
);

function positive(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}

export function retentionOptions(v: unknown): v is RetentionOptions {
  return (
    record(v) &&
    positive(v["max_tiers"]) &&
    positive(v["max_graph_seconds"]) &&
    v["max_graph_seconds"] <= MAX_SECONDS &&
    positive(v["max_pre_event_seconds"]) &&
    positive(v["max_records"])
  );
}

function target(v: unknown): v is Target {
  if (v === "workshop") return true;
  return (
    record(v) && Object.keys(v).length === 1 && (label(v["profile"]) || device(v["device"]) || series(v["series"]))
  );
}

function tier(v: unknown): v is Tier {
  return record(v) && (v["after_seconds"] === 0 || positive(v["after_seconds"])) && positive(v["bucket_seconds"]);
}

function graph(v: unknown): v is Graph {
  return record(v) && listOf(v["tiers"], tier) && (v["retain_seconds"] === null || positive(v["retain_seconds"]));
}

function buffer(v: unknown): v is BufferBounds {
  return record(v) && positive(v["seconds"]) && positive(v["max_records"]);
}

export function retentionRule(v: unknown): v is RetentionRule {
  return (
    record(v) &&
    target(v["target"]) &&
    ("graph" in v || "pre_event" in v) &&
    (!("graph" in v) || graph(v["graph"])) &&
    (!("pre_event" in v) || buffer(v["pre_event"]))
  );
}

function targetKey(target: Target) {
  if (target === "workshop") return target;
  if ("profile" in target) return `profile:${target.profile}`;
  if ("device" in target) return `device:${deviceKey(target.device)}`;
  return `series:${seriesKey(target.series)}`;
}

export interface RetentionError {
  readonly field: string;
  readonly code: "age" | "tier-age" | "interval" | "tier-interval" | "expiry" | "window" | "records";
}

function inRange(value: number, above: number, max: number) {
  return Number.isSafeInteger(value) && value > above && value <= max;
}

// The same limits apply to a complete replacement document and to a draft field.
export function graphError(graph: Graph, options: RetentionOptions): RetentionError | null {
  const max = options.max_graph_seconds;
  let age = -1;
  let width = 0;
  for (const [index, { after_seconds, bucket_seconds }] of graph.tiers.entries()) {
    if (!inRange(after_seconds, age, max)) {
      return { field: `age-${index}`, code: age < 0 ? "age" : "tier-age" };
    }
    if (!inRange(bucket_seconds, width, max)) {
      return { field: `interval-${index}`, code: width === 0 ? "interval" : "tier-interval" };
    }
    age = after_seconds;
    width = bucket_seconds;
  }
  const expiry = graph.retain_seconds;
  if (expiry !== null && !inRange(expiry, Math.max(age, 0), max)) return { field: "expiry", code: "expiry" };
  return null;
}

export function bufferError(bounds: BufferBounds, options: RetentionOptions): RetentionError | null {
  if (!inRange(bounds.seconds, 0, options.max_pre_event_seconds)) return { field: "window", code: "window" };
  if (!inRange(bounds.max_records, 0, options.max_records)) return { field: "records", code: "records" };
  return null;
}

function withinLimits({ graph, pre_event }: RetentionRule, options: RetentionOptions) {
  if (graph && (graph.tiers.length > options.max_tiers || graphError(graph, options))) return false;
  return !pre_event || !bufferError(pre_event, options);
}

export function validRetention(edit: Edit, options: RetentionOptions) {
  const profiles = new Set(edit.profiles.map(({ id }) => id));
  const seen = new Set<string>();
  for (const rule of edit.retention) {
    const { target } = rule;
    if (target !== "workshop" && "profile" in target && !profiles.has(target.profile)) return false;
    if (!withinLimits(rule, options)) return false;
    seen.add(targetKey(target));
  }
  return seen.size === edit.retention.length;
}

export const MINUTE = 60;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

function duration(seconds: number) {
  if (seconds && seconds % DAY === 0) return `${seconds / DAY} d`;
  if (seconds && seconds % HOUR === 0) return `${seconds / HOUR} h`;
  if (seconds && seconds % MINUTE === 0) return `${seconds / MINUTE} min`;
  return `${seconds} s`;
}

export function graphLabel({ tiers, retain_seconds }: Graph) {
  const resolution = tiers
    .map((tier) => `${duration(tier.bucket_seconds)} summaries after ${duration(tier.after_seconds)}`)
    .join(", ");
  const expiry = retain_seconds === null ? "no scheduled expiry" : `keep for ${duration(retain_seconds)}`;
  return `${resolution || "Captured resolution"} · ${expiry}`;
}

export function bufferLabel({ seconds, max_records }: BufferBounds) {
  return `${duration(seconds)} · Up to ${max_records} readings per series`;
}
