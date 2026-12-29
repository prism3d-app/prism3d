import type { JobAddress } from "./api";
import { type Job, jobInProgress, type Profile } from "./wire";

export type Draft = { readonly number: number; readonly profile: Profile };
export type Active = Draft & { readonly address: JobAddress };
type Tracking = { readonly status: "tracking"; readonly job?: Job; readonly offline?: true } & Active;
export type Screen =
  | { readonly status: "idle" }
  | ({ readonly status: "confirm" } & Draft)
  | ({ readonly status: "preparing" } & Draft)
  | Tracking
  | { readonly status: "failed"; readonly number: number; readonly code: string };

export const idle: Screen = { status: "idle" };
export type TerminalScreen = Exclude<Screen, { status: "idle" | "confirm" | "preparing" }>;

export function confirmation(screen: Screen, number: number) {
  return screen.status === "confirm" && screen.number === number ? screen : undefined;
}

export function tracking(screen: Screen, address: JobAddress) {
  return screen.status === "tracking" && screen.address === address ? screen : undefined;
}

export function needsStatus(screen: Screen): screen is Tracking {
  return screen.status === "tracking" && (!screen.job || jobInProgress(screen.job));
}

export function cancellation(screen: Screen) {
  if (screen.status !== "tracking" || !screen.job || !jobInProgress(screen.job)) return undefined;
  return { address: screen.address, attempt: screen.job.attempt };
}
