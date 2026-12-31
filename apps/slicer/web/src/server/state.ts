import type { EditorPlateId } from "../open/editor-document";
import type { JobAddress } from "./api";
import { profileVolume } from "./choices";
import { type Job, jobInProgress, type Profile } from "./wire";

export type Draft = { readonly editorPlate: EditorPlateId; readonly number: number; readonly profile: Profile };
export type Active = Draft & { readonly address: JobAddress };
type Tracking = { readonly status: "tracking"; readonly job?: Job; readonly offline?: true } & Active;
export type Screen =
  | { readonly status: "idle" }
  | ({ readonly status: "confirm" } & Draft)
  | ({ readonly status: "preparing" } & Draft)
  | Tracking
  | { readonly status: "failed"; readonly editorPlate: EditorPlateId; readonly code: string };

export const idle: Screen = { status: "idle" };
export type TerminalScreen = Exclude<Screen, { status: "idle" | "confirm" | "preparing" }>;

export function forProfile(screen: Screen, profile: Profile | undefined): Screen {
  if (screen.status === "failed" && screen.code === "outside-volume" && (!profile || !profileVolume(profile))) {
    return idle;
  }
  return screen;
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
