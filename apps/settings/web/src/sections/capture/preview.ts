import { listOf, record } from "../sign-in/session";
import {
  type Binding,
  binding,
  type Effective,
  type Eligibility,
  effective,
  eligibility,
  type Series,
  series,
  type Target,
  target,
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
  readonly assigned_before: readonly Target[];
  readonly assigned_after: readonly Target[];
}
export interface Preview {
  readonly revision: string;
  readonly impacts: readonly Impact[];
  readonly preserved: readonly Preserved[];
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
    listOf(v["before"], record) &&
    listOf(v["after"], record) &&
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
    (v["archives"] === undefined || archives(v["archives"]))
  );
}
