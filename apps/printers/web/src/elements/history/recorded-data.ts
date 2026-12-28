import type { Resource } from "@prism3d/shared/runtime";
import {
  type Channel,
  getGraph,
  getJob,
  getPrint,
  getReading,
  liveVisit,
  type PrintGraph,
  PrintReadError,
  type PrintSelection,
  printVisit,
  type Sample,
} from "./print-data";
import { readArchive, readPage, readRecorded } from "./recorded-wire";

export interface PrintRun extends Omit<PrintSelection, "channels" | "preferred"> {
  readonly recorded: true;
  readonly recorded_at: string;
  readonly ended_at: string | null;
  readonly outcome: "succeeded" | "failed" | "interrupted" | null;
}

export type RecordedPrint = PrintRun & PrintSelection;

export interface PrintPage {
  readonly prints: readonly PrintRun[];
  readonly next: string | null;
}

export interface SessionGap {
  readonly from: string;
  readonly to: string;
  readonly reason: "disabled" | "capacity" | "interrupted" | "sampled";
}

type ArchiveScope = Pick<PrintGraph, "printer_id" | "job_id" | "capability" | "channel" | "unit" | "from" | "to">;

export type Archive = ArchiveScope &
  (
    | { readonly state: "not_saved" | "pending" | "expired" | "unavailable" | "over_budget" }
    | {
        readonly state: "verified" | "verified_partial";
        readonly observations: readonly Sample[];
        readonly session_gaps: readonly SessionGap[];
      }
  );

const PAGE_SIZE = 25;

export function pageResource(before: string | null) {
  return {
    ...printVisit,
    staleTime: 0,
    key: ["prints", PAGE_SIZE, before],
    async read(context) {
      const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (before !== null) query.set("before", before);
      const value = await getPrint(context, `prints?${query}`);
      if (value === undefined) throw new PrintReadError("request");
      return readPage(value, before, PAGE_SIZE);
    },
  } satisfies Resource<PrintPage>;
}

function runKey({ job_id, started_at, ended_at, threshold, recorded_at, outcome }: PrintRun) {
  return [job_id, started_at, ended_at, threshold, recorded_at, outcome];
}

export function recordedResource(run: PrintRun) {
  return {
    // Even a closed job can lose its binding while the change stream is down.
    ...liveVisit,
    staleTime: 0,
    key: ["history", run.printer_id, "recorded", "selection", ...runKey(run)],
    async read(context) {
      if (!run.recorded) throw new PrintReadError("invalid");
      return readRecorded(await getJob(context, run), run);
    },
  } satisfies Resource<RecordedPrint>;
}

export function retainedResource(print: RecordedPrint, channel: Channel) {
  return {
    ...(print.ended_at === null ? liveVisit : printVisit),
    staleTime: 0,
    key: ["history", print.printer_id, "recorded", "graph", ...runKey(print), channel.capability, channel.id],
    async read(context) {
      if (!print.recorded) throw new PrintReadError("invalid");
      return getGraph(context, print, channel, print.ended_at);
    },
  } satisfies Resource<PrintGraph>;
}

export function archiveResource(print: RecordedPrint, channel: Channel) {
  return {
    ...printVisit,
    staleTime: 0,
    // A sampled notice invalidates ["history", printer_id], never an authorized archive read.
    key: ["archive", print.printer_id, ...runKey(print), channel.capability, channel.id],
    async read(context) {
      if (!print.recorded || print.ended_at === null) throw new PrintReadError("invalid");
      const value = await getReading(context, print, channel, "archive");
      return readArchive(value, print, channel, print.ended_at);
    },
  } satisfies Resource<Archive>;
}
