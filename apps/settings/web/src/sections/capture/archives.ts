import { listOf, record } from "../sign-in/session";
import type { ProfileId } from "./api";
import { type Device, device, deviceKey, type Target, target } from "./channels";
import { label } from "./sampling";

export interface Policy {
  readonly id: string;
  readonly revision: string;
  readonly approval: string;
}

export interface Reading extends Device {
  readonly capability: string;
  readonly channel: string;
  readonly revision: string;
}

interface Eligible {
  readonly target: Target;
  readonly channel: Reading;
}

interface Choice {
  readonly name: string;
  readonly policy: Policy;
}

export interface ArchiveOptions {
  readonly channels: readonly Eligible[];
  readonly policies: readonly Choice[];
  readonly max_channels: number;
  readonly max_records: number;
  readonly max_retention_days: number;
}

export const outcomes = { failed: "Failed", succeeded: "Successful", interrupted: "Interrupted" };
export type Outcome = keyof typeof outcomes;

export interface ArchiveRule {
  readonly profile: ProfileId;
  readonly target: Target;
  readonly channels: readonly Reading[];
  readonly outcomes: readonly Outcome[];
  readonly policy: Policy;
  readonly max_records: number;
  readonly retention_days: number | null;
}

export function samePolicy(a: Policy, b: Policy) {
  return a.id === b.id && a.revision === b.revision && a.approval === b.approval;
}

export function readingKey(item: Reading) {
  return JSON.stringify([deviceKey(item), item.capability, item.channel, item.revision]);
}

export function applicable(owner: Target, item: Reading) {
  return "machine" in owner
    ? item.capability === "temperature" || item.capability === "fan_speed"
    : item.capability === "power" || item.capability === "energy";
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function policy(value: unknown): value is Policy {
  return record(value) && label(value["id"]) && label(value["revision"]) && label(value["approval"]);
}

function reading(value: unknown): value is Reading {
  return (
    record(value) && device(value) && label(value["channel"]) && label(value["capability"]) && label(value["revision"])
  );
}

function choice(value: unknown): value is Choice {
  return record(value) && label(value["name"]) && policy(value["policy"]);
}

function eligible(value: unknown): value is Eligible {
  return record(value) && target(value["target"]) && reading(value["channel"]);
}

export function archiveOptions(value: unknown): value is ArchiveOptions {
  return (
    record(value) &&
    positive(value["max_channels"]) &&
    positive(value["max_records"]) &&
    positive(value["max_retention_days"]) &&
    listOf(value["channels"], eligible) &&
    listOf(value["policies"], choice)
  );
}

function outcome(value: unknown): value is Outcome {
  return label(value) && Object.hasOwn(outcomes, value);
}

function eligibleOutcomes(owner: Target, values: unknown) {
  return (
    listOf(values, outcome) &&
    values.length > 0 &&
    new Set(values).size === values.length &&
    ("machine" in owner || !values.includes("failed"))
  );
}

function selected(owner: Target, channels: unknown) {
  return listOf(channels, reading) && channels.length > 0 && channels.every((item) => applicable(owner, item));
}

function limits(records: unknown, days: unknown) {
  return positive(records) && (days === null || positive(days));
}

export function archiveRule(value: unknown): value is ArchiveRule {
  if (!record(value)) return false;
  const { profile, target: owner, channels, outcomes, policy: ref, max_records, retention_days } = value;
  return (
    label(profile) &&
    target(owner) &&
    policy(ref) &&
    limits(max_records, retention_days) &&
    selected(owner, channels) &&
    eligibleOutcomes(owner, outcomes)
  );
}
