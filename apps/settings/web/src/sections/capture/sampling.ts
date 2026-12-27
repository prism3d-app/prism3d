import { record, text } from "../sign-in/session";

export const phases = {
  idle: "Idle",
  preparation: "Preparation",
  print: "Printing",
  pause: "Paused",
  fault: "Fault",
  cooldown: "Cooldown",
};
export const purposes = {
  history: "Graph history",
  pre_event: "Pre-event",
  detector: "Ordered automation input",
  archive: "Archive input",
};
export type Phase = keyof typeof phases;
export type Purpose = keyof typeof purposes;
export type Sampling = "off" | "full" | "on_change" | { readonly interval_seconds: number };
export interface Cell {
  readonly phase: Phase;
  readonly purpose: Purpose;
  readonly sampling: Sampling;
}

// The wire representation is a non-zero unsigned 32-bit count of seconds.
export const MAX_SECONDS = 4_294_967_295;
export const label = (v: unknown): v is string => text(v) && v.trim() !== "";
export const phase = (v: unknown): v is Phase => text(v) && Object.hasOwn(phases, v);
export const purpose = (v: unknown): v is Purpose => text(v) && Object.hasOwn(purposes, v);

export function interval(v: unknown): v is { readonly interval_seconds: number } {
  if (!record(v)) return false;
  const seconds = v["interval_seconds"];
  return typeof seconds === "number" && Number.isInteger(seconds) && seconds > 0 && seconds <= MAX_SECONDS;
}

export function sampling(v: unknown): v is Sampling {
  return v === "off" || v === "on_change" || v === "full" || interval(v);
}

export function cell(v: unknown): v is Cell {
  return record(v) && phase(v["phase"]) && purpose(v["purpose"]) && sampling(v["sampling"]);
}
