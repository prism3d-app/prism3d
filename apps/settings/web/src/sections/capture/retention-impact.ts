import { html } from "lit";
import { listOf, record } from "../sign-in/session";
import type { Edit } from "./api";
import { profileLabel } from "./assignment";
import { type Origin, origin } from "./channels";

const sources = {
  device: "Device override",
  series: "Reading override",
  workshop: "Workshop defaults",
  release: "Release",
};
export function source(edit: Edit, origin: Origin | "release") {
  return typeof origin === "string" ? sources[origin] : `Profile ${profileLabel(edit, origin.profile)}`;
}

function positiveInteger(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}

// Release graph policies may have fractional seconds. Only display them; never round into an edit.
function duration(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

function retentionOrigin(v: unknown): v is Origin | "release" {
  return v === "release" || origin(v);
}

function tier(v: unknown): v is { after_seconds: number; bucket_seconds: number } {
  return record(v) && (v["after_seconds"] === 0 || duration(v["after_seconds"])) && duration(v["bucket_seconds"]);
}

function graph(edit: Edit, v: unknown) {
  if (!record(v)) return null;
  const { tiers, retain_seconds: seconds, origin: from } = v;
  if (!listOf(tiers, tier) || !(seconds === null || duration(seconds)) || !retentionOrigin(from)) return null;
  const resolution = tiers.map((t) => `${t.bucket_seconds} s buckets after ${t.after_seconds} s`).join(", ");
  const expiry = seconds === null ? "no scheduled expiry" : `keep for ${seconds} s`;
  return `${resolution || "Captured resolution"} · ${expiry} · ${source(edit, from)}`;
}

function buffer(edit: Edit, v: unknown) {
  if (!record(v)) return null;
  const { seconds, max_records: limit, origin: from } = v;
  if (!positiveInteger(seconds) || !positiveInteger(limit) || !retentionOrigin(from)) return null;
  return `${seconds} s · Up to ${limit} readings · ${source(edit, from)}`;
}

function bounds(edit: Edit, v: unknown) {
  if (!record(v)) return null;
  const history = graph(edit, v["graph"]);
  const prefix = buffer(edit, v["pre_event"]);
  return history && prefix ? { history, prefix } : null;
}

export function retentionImpact(v: unknown, base: Edit, edit: Edit) {
  const before = record(v) && bounds(base, v["before"]);
  const after = record(v) && bounds(edit, v["after"]);
  if (!before || !after)
    return html`<div role="group" aria-label="Retention and buffer" data-retention="unknown">Retention changes. Details are unavailable.</div>`;
  return html`<div role="group" aria-label="Retention and buffer" data-retention="changed">
    <strong>Retention and buffer</strong>
    <p>Graph: ${before.history} → ${after.history}</p>
    <p>Pre-event: ${before.prefix} → ${after.prefix}</p>
  </div>`;
}
