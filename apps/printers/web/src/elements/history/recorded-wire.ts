import { record, text } from "../../fleet-data/wire";
import type { Channel, Sample } from "./print-data";
import { instant, readChannels, readOpening, readScope, sample, valid } from "./print-wire";
import type { Archive, PrintPage, PrintRun, RecordedPrint, SessionGap } from "./recorded-data";

function run(value: unknown): PrintRun {
  valid(record(value));
  const opening = readOpening(value);
  const { recorded_at } = opening;
  valid(recorded_at !== null);
  const { ended_at, outcome } = value;
  if (ended_at === null) {
    valid(outcome === null);
  } else {
    valid(text(ended_at) && instant(ended_at) > instant(opening.started_at));
    valid(outcome === "succeeded" || outcome === "failed" || outcome === "interrupted");
  }
  return { ...opening, recorded: true, recorded_at, ended_at, outcome };
}

// Print positions are positive i64s. Never round a cursor through a JS number.
const MAX_POSITION = 9_223_372_036_854_775_807n;

function position(value: unknown): value is string {
  return text(value) && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= MAX_POSITION;
}

export function readPage(value: unknown, before: string | null, limit: number): PrintPage {
  valid(record(value));
  const { prints, next } = value;
  valid(Array.isArray(prints) && prints.length <= limit);
  valid(next === null || position(next));
  if (next !== null && before !== null) valid(position(before) && BigInt(next) < BigInt(before));
  const rows = prints.map(run);
  valid(new Set(rows.map((row) => row.job_id)).size === rows.length);
  return { prints: rows, next };
}

export function readRecorded(value: unknown, selected: PrintRun): RecordedPrint {
  valid(record(value));
  const print = run(value);
  valid(print.printer_id === selected.printer_id && print.job_id === selected.job_id);
  valid(print.threshold === selected.threshold && instant(print.recorded_at) === instant(selected.recorded_at));
  valid(instant(print.started_at) === instant(selected.started_at));
  // A job selected while open can finish, but a committed close cannot move or disappear.
  if (selected.ended_at !== null) {
    valid(print.ended_at !== null && instant(print.ended_at) === instant(selected.ended_at));
    valid(print.outcome === selected.outcome);
  }
  return { ...print, ...readChannels(value) };
}

function observation(value: unknown, start: bigint, end: bigint): value is Sample {
  if (!sample(value)) return false;
  const at = instant(value.at);
  return start <= at && at < end;
}

function sessionGap(value: unknown, start: bigint, end: bigint): SessionGap {
  valid(record(value));
  const { from, to, reason } = value;
  valid(text(from) && text(to));
  valid(reason === "disabled" || reason === "capacity" || reason === "interrupted" || reason === "sampled");
  const left = instant(from);
  const right = instant(to);
  valid(start <= left && left < right && right <= end);
  return { from, to, reason };
}

function status(state: unknown) {
  valid(
    state === "not_saved" ||
      state === "pending" ||
      state === "expired" ||
      state === "unavailable" ||
      state === "over_budget",
  );
  return state;
}

export function readArchive(value: unknown, print: RecordedPrint, channel: Channel, endedAt: string): Archive {
  valid(record(value));
  const { scope, start, end } = readScope(value, print, channel);
  valid(end === instant(endedAt));
  const { state, observations, session_gaps } = value;
  if (state !== "verified" && state !== "verified_partial") {
    valid(observations === undefined && session_gaps === undefined);
    return { ...scope, state: status(state) };
  }
  valid(Array.isArray(observations) && Array.isArray(session_gaps));
  valid(state === (session_gaps.length ? "verified_partial" : "verified"));
  // Delivery order can differ from event time, and session limitations may overlap.
  valid(observations.every((row) => observation(row, start, end)));
  const gaps = session_gaps.map((row) => sessionGap(row, start, end));
  return { ...scope, state, observations, session_gaps: gaps };
}
