import {
  type Cell,
  type Edit,
  MAX_SECONDS,
  type Phase,
  type Profile,
  type ProfileId,
  type Purpose,
  type Sampling,
} from "./api";

export interface Draft {
  readonly base: Edit;
  readonly id: ProfileId | null;
  readonly name: string;
  readonly schedule: readonly Cell[];
  readonly trigger: string;
}

export const modes = {
  inherit: "Inherit",
  off: "Off",
  on_change: "On change",
  interval: "Interval",
  full: "Every received reading",
};
export type Mode = keyof typeof modes;

// crypto.randomUUID isn't available on a workshop served over local HTTP.
export function newProfile(name: string, schedule: readonly Cell[]): Profile {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return { id, name, schedule };
}

export function validName(name: string) {
  return name.trim() !== "" && !/\p{Cc}/u.test(name);
}

export function sample(schedule: readonly Cell[], phase: Phase, purpose: Purpose) {
  return schedule.find((cell) => cell.phase === phase && cell.purpose === purpose)?.sampling;
}

export function describe(value: Sampling | undefined, workshop: boolean) {
  if (value === undefined) return workshop ? "Off (unset)" : modes.inherit;
  return typeof value === "object" ? `Every ${value.interval_seconds} s` : modes[value];
}

export interface Choice {
  readonly phase: Phase;
  readonly purpose: Purpose;
  readonly mode: Mode;
  readonly seconds: string;
}

export function choice(draft: Pick<Draft, "schedule">, phase: Phase, purpose: Purpose): Choice {
  const current = sample(draft.schedule, phase, purpose);
  return typeof current === "object"
    ? { phase, purpose, mode: "interval", seconds: String(current.interval_seconds) }
    : { phase, purpose, mode: current ?? "inherit", seconds: "" };
}

export function keep(draft: Draft, current: Choice): Draft | null {
  const schedule = changeCell(draft.schedule, current);
  return schedule && { ...draft, schedule };
}

export function changeCell(cells: readonly Cell[], { phase, purpose, mode, seconds }: Choice) {
  const interval = Number(seconds);
  if (mode === "interval" && (!/^\d+$/.test(seconds) || interval < 1 || interval > MAX_SECONDS)) return null;
  const matches = (cell: Cell) => cell.phase === phase && cell.purpose === purpose;
  const schedule = cells.filter((cell) => !matches(cell));
  if (mode !== "inherit") {
    const sampling = mode === "interval" ? { interval_seconds: interval } : mode;
    schedule.push({ ...cells.find(matches), phase, purpose, sampling });
  }
  return schedule;
}

export function original(draft: Draft) {
  return draft.base.profiles.find(({ id }) => id === draft.id);
}

export function proposal(draft: Draft): Edit {
  const { base, id, schedule } = draft;
  if (id === null) return { ...base, workshop: schedule };
  const previous = original(draft);
  const profile = { ...previous, id, name: draft.name.trim(), schedule };
  const profiles = previous ? base.profiles.map((row) => (row.id === id ? profile : row)) : [...base.profiles, profile];
  return { ...base, profiles };
}

export function differences(draft: Draft) {
  const previous = draft.id === null ? draft.base.workshop : (original(draft)?.schedule ?? []);
  const keys = [
    ...previous,
    ...draft.schedule.filter(({ phase, purpose }) => sample(previous, phase, purpose) === undefined),
  ];
  return keys.flatMap(({ phase, purpose }) => {
    const before = sample(previous, phase, purpose);
    const after = sample(draft.schedule, phase, purpose);
    if (typeof before === "object" && typeof after === "object" && before.interval_seconds === after.interval_seconds)
      return [];
    return before === after ? [] : [{ phase, purpose, before, after }];
  });
}
