import { html, nothing } from "lit";
import { listOf, record } from "../sign-in/session";
import type { Capture, Edit } from "./api";
import { profileLabel } from "./assignment";
import { type Origin, origin } from "./channels";
import { bufferLabel, graphLabel } from "./retention";

const sources = {
  device: "Device override",
  series: "Reading override",
  workshop: "Workshop defaults",
  release: "Release",
};
function source(edit: Edit, origin: Origin | "release") {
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
  return `${graphLabel({ tiers, retain_seconds: seconds })} · ${source(edit, from)}`;
}

function buffer(edit: Edit, v: unknown) {
  if (!record(v)) return null;
  const { seconds, max_records: limit, origin: from } = v;
  if (!positiveInteger(seconds) || !positiveInteger(limit) || !retentionOrigin(from)) return null;
  return `${bufferLabel({ seconds, max_records: limit })} · ${source(edit, from)}`;
}

function bounds(edit: Edit, v: unknown, withBuffer: boolean) {
  if (!record(v)) return null;
  const history = graph(edit, v["graph"]);
  const prefix = withBuffer ? buffer(edit, v["pre_event"]) : null;
  return history && (!withBuffer || prefix) ? { history, prefix } : null;
}

export function retentionImpact(v: unknown, base: Capture, edit: Edit) {
  const withBuffer = base.purposes.includes("pre_event");
  const label = withBuffer ? "Retention and buffer" : "Graph history";
  const before = record(v) && bounds(base.edit, v["before"], withBuffer);
  const after = record(v) && bounds(edit, v["after"], withBuffer);
  if (!before || !after)
    return html`<div role="group" aria-label=${label} data-retention="unknown">Retention changes. Details are unavailable.</div>`;
  return html`<div role="group" aria-label=${label} data-retention="changed">
    <strong>${label}</strong>
    <p>Graph: ${before.history} → ${after.history}</p>
    ${withBuffer ? html`<p>Pre-event: ${before.prefix} → ${after.prefix}</p>` : nothing}
  </div>`;
}
