import type { Capture, Edit, Phase, Purpose } from "./api";
import { type Channel, type Device, deviceKey, type Effective, type Series, seriesKey } from "./channels";
import { type Choice, changeCell, choice, describe } from "./draft";

export interface DeviceDraft {
  readonly base: Edit;
  readonly device: Device;
  readonly phase: Phase;
}

export interface OverrideDraft {
  readonly base: Edit;
  readonly channel: Channel;
  readonly scope: "series" | "device";
  readonly choice: Choice;
}

export function devices({ edit, channels }: Capture) {
  const known = [
    ...channels.map(({ series }) => series.device),
    ...edit.series.map(({ series }) => series.device),
    ...edit.devices.map(({ device }) => device),
    ...edit.assignments.map(({ device }) => device),
  ];
  return new Map(known.map((device) => [deviceKey(device), device]));
}

export function readings(data: Capture, device: Device) {
  const key = deviceKey(device);
  const active = data.channels.filter(({ series }) => deviceKey(series.device) === key);
  const registered = new Set(active.map(({ series }) => seriesKey(series)));
  const missing = data.edit.series.filter(
    ({ series }) => deviceKey(series.device) === key && !registered.has(seriesKey(series)),
  );
  return { active, missing };
}

export function assigned(edit: Edit, device: Device) {
  const assignment = edit.assignments.find((item) => deviceKey(item.device) === deviceKey(device));
  return edit.profiles.find(({ id }) => id === assignment?.profile);
}

export function local(edit: Edit, series: Series, scope: OverrideDraft["scope"]) {
  return scope === "device"
    ? edit.devices.find((item) => deviceKey(item.device) === deviceKey(series.device))
    : edit.series.find((item) => seriesKey(item.series) === seriesKey(series));
}

export function startOverride(
  base: Edit,
  channel: Channel,
  phase: Phase,
  purpose: Purpose,
  scope: OverrideDraft["scope"],
): OverrideDraft {
  const schedule = local(base, channel.series, scope)?.schedule ?? [];
  return { base, channel, scope, choice: choice({ schedule }, phase, purpose) };
}

export function unchanged({ base, channel, scope, choice: current }: OverrideDraft) {
  const saved = startOverride(base, channel, current.phase, current.purpose, scope).choice;
  return (
    current.mode === saved.mode && (current.mode !== "interval" || Number(saved.seconds) === Number(current.seconds))
  );
}

export function overrideEdit({ base, channel: { series }, scope, choice }: OverrideDraft): Edit | null {
  const prior = local(base, series, scope);
  const schedule = changeCell(prior?.schedule ?? [], choice);
  if (!schedule) return null;
  const update = <T extends Edit["devices"][number] | Edit["series"][number]>(rows: readonly T[], added: T) =>
    prior ? rows.map((row) => (row === prior ? { ...row, schedule } : row)) : [...rows, added];
  return scope === "device"
    ? { ...base, devices: update(base.devices, { device: series.device, schedule }) }
    : { ...base, series: update(base.series, { series, schedule }) };
}

export function effectiveLabel(edit: Edit, { origin, sampling }: Effective) {
  const labels = { device: "This device", series: "This reading", workshop: "Workshop default" };
  const source =
    typeof origin === "string"
      ? labels[origin]
      : `Profile: ${edit.profiles.find(({ id }) => id === origin.profile)?.name ?? origin.profile}`;
  return `${describe(sampling, false)} · ${source}`;
}
