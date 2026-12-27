import { listOf, record } from "../sign-in/session";
import type { Capture } from "./api";
import { type ArchiveRule, archiveRule } from "./archives";
import {
  type Binding,
  binding,
  type Channel,
  type Display,
  type Effective,
  type Eligibility,
  effective,
  eligibility,
  type Series,
  series,
  seriesKey,
  type Target,
  target,
  validDisplay,
} from "./channels";
import { type Cell, cell, label, type Phase, type Purpose, phase, purpose } from "./sampling";

export interface RuleImpact {
  readonly rule: string;
  readonly binding: Binding;
  readonly before: Eligibility;
  readonly after: Eligibility;
}
export interface Change {
  readonly phase: Phase;
  readonly purpose: Purpose;
  readonly before: Effective;
  readonly after: Effective;
  readonly rules: readonly RuleImpact[];
}
export interface Impact {
  readonly series: Series;
  readonly bindings: readonly Binding[];
  readonly changes: readonly Change[];
}
interface Preserved extends Cell {
  readonly series: Series;
  readonly origin: "device" | "series";
}
interface ArchiveChanges {
  readonly before: readonly ArchiveRule[];
  readonly after: readonly ArchiveRule[];
  readonly assigned_before: readonly Target[];
  readonly assigned_after: readonly Target[];
}
export interface Preview {
  readonly revision: string;
  readonly impacts: readonly Impact[];
  readonly preserved: readonly Preserved[];
  readonly display?: readonly Display[];
  readonly archives?: ArchiveChanges;
}

function affectedRule(v: unknown): v is RuleImpact {
  return record(v) && label(v["rule"]) && binding(v["binding"]) && eligibility(v["before"]) && eligibility(v["after"]);
}

function change(v: unknown): v is Change {
  return (
    record(v) &&
    phase(v["phase"]) &&
    purpose(v["purpose"]) &&
    effective(v["before"]) &&
    effective(v["after"]) &&
    listOf(v["rules"], affectedRule)
  );
}

function impact(v: unknown): v is Impact {
  return record(v) && series(v["series"]) && listOf(v["bindings"], binding) && listOf(v["changes"], change);
}

function preserved(v: unknown): v is Preserved {
  return record(v) && series(v["series"]) && (v["origin"] === "device" || v["origin"] === "series") && cell(v);
}

function archives(v: unknown): v is ArchiveChanges {
  return (
    record(v) &&
    listOf(v["before"], archiveRule) &&
    listOf(v["after"], archiveRule) &&
    listOf(v["assigned_before"], target) &&
    listOf(v["assigned_after"], target)
  );
}

export function isPreview(v: unknown): v is Preview {
  return (
    record(v) &&
    label(v["revision"]) &&
    listOf(v["impacts"], impact) &&
    listOf(v["preserved"], preserved) &&
    validDisplay(v["display"]) &&
    (v["archives"] === undefined || archives(v["archives"]))
  );
}

export function targetKey(target: Target) {
  return "machine" in target ? `machine:${target.machine}` : `place:${target.place}`;
}

export function bindingMatches(a: Binding, b: Binding) {
  return (
    a.revision === b.revision &&
    a.from === b.from &&
    a.until === b.until &&
    targetKey(a.resource) === targetKey(b.resource)
  );
}

function sameBindings(current: readonly Binding[], returned: readonly Binding[]) {
  if (current.length !== returned.length) return false;
  const remaining = [...current];
  for (const binding of returned) {
    const index = remaining.findIndex((item) => bindingMatches(item, binding));
    if (index < 0) return false;
    remaining.splice(index, 1);
  }
  return true;
}

function sameInputs(channel: Channel, change: Change) {
  if (change.purpose !== "detector") return !change.rules.length;
  const before = change.before.sampling;
  const after = change.after.sampling;
  // A change of source alone doesn't affect a detector.
  if (
    typeof before === "object" && typeof after === "object"
      ? before.interval_seconds === after.interval_seconds
      : before === after
  )
    return !change.rules.length;
  return (
    channel.rules.length === change.rules.length &&
    channel.rules.every((input) =>
      change.rules.some((impact) => impact.rule === input.rule && bindingMatches(impact.binding, input.binding)),
    )
  );
}

// The revision covers all registrations. The owner returns only impacted readings,
// but each must carry the complete set of bindings for that exact generation.
export function currentPreview(data: Capture, preview: Preview) {
  const registered = new Map(data.channels.map((channel) => [seriesKey(channel.series), channel]));
  if (preview.preserved.some(({ series }) => !registered.has(seriesKey(series)))) return false;
  return preview.impacts.every(({ series, bindings, changes }) => {
    const key = seriesKey(series);
    const channel = registered.get(key);
    if (!channel || !sameBindings(channel.bindings, bindings)) return false;
    registered.delete(key);
    const known = (rule: RuleImpact) => bindings.some((item) => bindingMatches(item, rule.binding));
    return changes.every((change) => change.rules.every(known) && sameInputs(channel, change));
  });
}
