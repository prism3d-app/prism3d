export type Command = "work" | "finish";

/** One worker's run. The ID tells a session that kept running from a new one. */
export interface Snapshot {
  readonly run: string;
  readonly beats: number;
  readonly working: boolean;
}
