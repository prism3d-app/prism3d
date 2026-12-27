import { listOf, record } from "../sign-in/session";
import type { ProfileId } from "./api";
import { type Cell, cell, interval, label, type Phase, phase, type Sampling, sampling } from "./sampling";

export interface Device {
  readonly source: string;
  readonly generation: string;
  readonly device: string;
}
export interface Series {
  readonly device: Device;
  readonly channel: string;
  readonly capability: string;
}
export type Target = { readonly machine: string } | { readonly place: string };
export interface Binding {
  readonly resource: Target;
  readonly revision: string;
  readonly from: string;
  readonly until: string | null;
}
export type Origin = "device" | "series" | "workshop" | { readonly profile: ProfileId };
export interface Effective {
  readonly sampling: Sampling;
  readonly origin: Origin;
}
export interface Setting extends Cell, Effective {}
export type Eligibility = "disabled" | "too_coarse" | "sufficient";
export interface RuleInput {
  readonly binding: Binding;
  readonly rule: string;
  readonly required: "every_change" | "every_reading" | { readonly interval_seconds: number };
  readonly eligibility: Eligibility;
  readonly interrupted: boolean;
}
export interface Channel {
  readonly series: Series;
  readonly phase: Phase;
  readonly bindings: readonly Binding[];
  readonly effective: readonly Setting[];
  readonly rules: readonly RuleInput[];
}

interface RuleName {
  readonly rule: string;
  readonly name: string;
}
interface BindingDisplay {
  readonly binding: Binding;
  readonly name: string | null;
  readonly rules: readonly RuleName[];
}
export interface Display {
  readonly series: Series;
  readonly device: string | null;
  readonly reading: string | null;
  readonly bindings: readonly BindingDisplay[];
}

export function deviceKey({ source, generation, device }: Device) {
  return JSON.stringify([source, generation, device]);
}

export function seriesKey({ device, capability, channel }: Series) {
  return JSON.stringify([deviceKey(device), capability, channel]);
}

export function deviceLabel({ device, source, generation }: Device) {
  return `Device ${device} · Source ${source} · Generation ${generation}`;
}

export function readingLabel({ capability, channel }: Series) {
  return `${capability.replaceAll("_", " ")} · Channel ${channel}`;
}

export function targetLabel(target: Target) {
  return "machine" in target ? `Machine ${target.machine}` : `Place ${target.place}`;
}

export function device(v: unknown): v is Device {
  return record(v) && label(v["source"]) && label(v["generation"]) && label(v["device"]);
}

export function series(v: unknown): v is Series {
  return record(v) && device(v["device"]) && label(v["capability"]) && label(v["channel"]);
}

export function target(v: unknown): v is Target {
  return record(v) && ("place" in v ? label(v["place"]) && !("machine" in v) : label(v["machine"]));
}

export function binding(v: unknown): v is Binding {
  return (
    record(v) &&
    target(v["resource"]) &&
    label(v["revision"]) &&
    label(v["from"]) &&
    (v["until"] === null || label(v["until"]))
  );
}

function ruleName(v: unknown): v is RuleName {
  return record(v) && label(v["rule"]) && label(v["name"]);
}

function bindingDisplay(v: unknown): v is BindingDisplay {
  return record(v) && binding(v["binding"]) && (v["name"] === null || label(v["name"])) && listOf(v["rules"], ruleName);
}

function display(v: unknown): v is Display {
  return (
    record(v) &&
    series(v["series"]) &&
    (v["device"] === null || label(v["device"])) &&
    (v["reading"] === null || label(v["reading"])) &&
    listOf(v["bindings"], bindingDisplay)
  );
}

export function validDisplay(v: unknown): v is readonly Display[] | undefined {
  return v === undefined || (listOf(v, display) && new Set(v.map((row) => seriesKey(row.series))).size === v.length);
}

export function origin(v: unknown): v is Origin {
  return v === "workshop" || v === "series" || v === "device" || (record(v) && label(v["profile"]));
}

export function effective(v: unknown): v is Effective {
  return record(v) && sampling(v["sampling"]) && origin(v["origin"]);
}

function setting(v: unknown): v is Setting {
  return cell(v) && effective(v);
}

export function eligibility(v: unknown): v is Eligibility {
  return v === "disabled" || v === "too_coarse" || v === "sufficient";
}

function ruleInput(v: unknown): v is RuleInput {
  if (!record(v)) return false;
  const required = v["required"];
  return (
    binding(v["binding"]) &&
    label(v["rule"]) &&
    (required === "every_reading" || required === "every_change" || interval(required)) &&
    eligibility(v["eligibility"]) &&
    typeof v["interrupted"] === "boolean"
  );
}

export function channel(v: unknown): v is Channel {
  return (
    record(v) &&
    series(v["series"]) &&
    phase(v["phase"]) &&
    listOf(v["bindings"], binding) &&
    listOf(v["effective"], setting) &&
    listOf(v["rules"], ruleInput)
  );
}
