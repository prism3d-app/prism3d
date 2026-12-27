import type { SessionState } from "@prism3d/shared/runtime";

/** What the worker is asked to become. */
export type Command = SessionState;

/** One worker's run. The ID tells a session that kept running from a new one. */
export interface Snapshot {
  readonly run: string;
  readonly beats: number;
  readonly state: SessionState;
}
