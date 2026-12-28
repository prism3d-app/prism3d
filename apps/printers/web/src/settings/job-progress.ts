import { record } from "../fleet-data/wire";

export const progressEvents = ["milestones_enabled", "near_end_enabled", "bambu_error_enabled"] as const;
export type ProgressEvent = (typeof progressEvents)[number];
export type Percent = number;

export interface Thresholds {
  readonly milestones: readonly Percent[];
  readonly near_end: Percent;
}

export interface JobProgress extends Thresholds, Readonly<Record<ProgressEvent, boolean>> {}

const MAX_PERCENT = 99;

function percent(value: unknown): value is Percent {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_PERCENT;
}

function ordered(milestones: readonly Percent[], nearEnd: Percent) {
  if (milestones.length === 0) return false;
  let previous = 0;
  for (const current of milestones) {
    if (current <= previous || current >= nearEnd) return false;
    previous = current;
  }
  return true;
}

export function progress(value: unknown): JobProgress {
  if (!record(value)) throw new Error("Invalid progress preferences");
  const { milestones, near_end, milestones_enabled, near_end_enabled, bambu_error_enabled } = value;
  return {
    ...thresholds(milestones, near_end),
    milestones_enabled: toggle(milestones_enabled),
    near_end_enabled: toggle(near_end_enabled),
    bambu_error_enabled: toggle(bambu_error_enabled),
  };
}

function toggle(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("Invalid progress event preference");
  return value;
}

function thresholds(milestones: unknown, near_end: unknown): Thresholds {
  if (
    !Array.isArray(milestones) ||
    !milestones.every(percent) ||
    !percent(near_end) ||
    !ordered(milestones, near_end)
  ) {
    throw new Error("Invalid progress thresholds");
  }
  return { milestones, near_end };
}

function field(text: string) {
  return /^\d+$/.test(text.trim()) ? Number(text) : NaN;
}

export function parseThresholds(milestones: string, nearEnd: string): Thresholds | undefined {
  const list = milestones.split(",").map(field);
  const end = field(nearEnd);
  if (!list.every(percent) || !percent(end) || !ordered(list, end)) return undefined;
  return { milestones: list, near_end: end };
}

export function progressChanged(before: JobProgress, after: JobProgress) {
  return (
    before.near_end !== after.near_end ||
    before.milestones.join(",") !== after.milestones.join(",") ||
    progressEvents.some((event) => before[event] !== after[event])
  );
}
