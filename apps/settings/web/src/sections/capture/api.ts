import type { BrowserRuntime, Mutation, Resource, Session } from "@prism3d/shared/runtime";
import { host, json, listOf, record, SettingsReadError } from "../sign-in/session";
import { type ArchiveOptions, type ArchiveRule, archiveOptions, archiveRule } from "./archives";
import {
  type Channel,
  channel,
  type Device,
  type Display,
  device,
  deviceKey,
  type Series,
  series,
  seriesKey,
  validDisplay,
} from "./channels";
import { isPreview, type Preview } from "./preview";
import {
  type RetentionOptions,
  type RetentionRule,
  retentionOptions,
  retentionRule,
  validRetention,
} from "./retention";
import { type Cell, cell, label, type Phase, type Purpose, phase, purpose } from "./sampling";

export { type Cell, MAX_SECONDS, type Phase, type Purpose, phases, purposes, type Sampling } from "./sampling";
export interface Schedule {
  readonly name: string;
  readonly schedule: readonly Cell[];
}
export type ProfileId = string;
export interface Profile extends Schedule {
  readonly id: ProfileId;
}
export interface Edit {
  readonly revision: string;
  readonly workshop: readonly Cell[];
  readonly profiles: readonly Profile[];
  readonly assignments: readonly { readonly device: Device; readonly profile: ProfileId }[];
  readonly devices: readonly { readonly device: Device; readonly schedule: readonly Cell[] }[];
  readonly series: readonly { readonly series: Series; readonly schedule: readonly Cell[] }[];
  readonly retention: readonly RetentionRule[];
  readonly archives?: readonly ArchiveRule[];
}
export interface Capture {
  readonly edit: Edit;
  readonly retention_options: RetentionOptions;
  readonly archive_options?: ArchiveOptions;
  readonly phases: readonly Phase[];
  readonly purposes: readonly Purpose[];
  readonly presets: readonly Schedule[];
  readonly channels: readonly Channel[];
  readonly display?: readonly Display[];
}

const path = "settings/capture";
const key = ["settings", "capture"];

function schedule(v: unknown): v is Schedule {
  return record(v) && label(v["name"]) && listOf(v["schedule"], cell);
}

function profile(v: unknown): v is Profile {
  return record(v) && label(v["id"]) && schedule(v);
}

function assignments(v: unknown): v is Edit["assignments"] {
  if (!listOf(v, record)) return false;
  const keys = new Set<string>();
  for (const row of v) {
    if (!label(row["profile"]) || !device(row["device"])) return false;
    keys.add(deviceKey(row["device"]));
  }
  return keys.size === v.length;
}

function deviceOverride(v: unknown): v is Edit["devices"][number] {
  return record(v) && device(v["device"]) && listOf(v["schedule"], cell);
}

function seriesOverride(v: unknown): v is Edit["series"][number] {
  return record(v) && series(v["series"]) && listOf(v["schedule"], cell);
}

function samplingSettings(v: Record<string, unknown>) {
  return (
    listOf(v["workshop"], cell) &&
    listOf(v["profiles"], profile) &&
    assignments(v["assignments"]) &&
    listOf(v["devices"], deviceOverride) &&
    listOf(v["series"], seriesOverride)
  );
}

// Validate in place: a replacement must include settings owned by other panels.
function editable(v: unknown): v is Edit {
  return (
    record(v) &&
    label(v["revision"]) &&
    samplingSettings(v) &&
    listOf(v["retention"], retentionRule) &&
    (v["archives"] === undefined || listOf(v["archives"], archiveRule))
  );
}

function validOptions(v: Record<string, unknown>) {
  return (
    editable(v["edit"]) &&
    retentionOptions(v["retention_options"]) &&
    validRetention(v["edit"], v["retention_options"]) &&
    (v["archive_options"] === undefined || archiveOptions(v["archive_options"]))
  );
}

function valid(v: unknown): v is Capture {
  return (
    record(v) &&
    validOptions(v) &&
    listOf(v["phases"], phase) &&
    listOf(v["purposes"], purpose) &&
    listOf(v["presets"], schedule) &&
    validDisplay(v["display"]) &&
    listOf(v["channels"], channel) &&
    new Set(v["channels"].map((row) => seriesKey(row.series))).size === v["channels"].length
  );
}

function denied(response: Response) {
  return [401, 403].includes(response.status) || response.headers.get("x-filament-access") === "denied";
}

export function captureResource(expected: Session): Resource<Capture> {
  return {
    owner: host,
    key,
    oneVisit: true,
    reportRefreshing: true,
    async read({ request, session }) {
      // Readers can reattach to a replacement session before Settings disconnects.
      if (session !== expected || session.access.role !== "admin") throw new SettingsReadError(403);
      const response = await request(path, {
        redirect: "error",
        headers: { "X-Filament-If-Profile": session.access.profile },
      });
      if (denied(response)) throw new SettingsReadError(403);
      const data = response.ok ? await json(response) : null;
      if (!valid(data)) throw new SettingsReadError(response.status);
      return data;
    },
  };
}

type Operation = "preview" | "save";
export type Outcome =
  | { readonly kind: "review"; readonly preview: Preview }
  | { readonly kind: "denied" | "conflict" | "policy" | "invalid" | "failed" | "unconfirmed" | "saved" };

interface Submission {
  readonly operation: Operation;
  readonly signal: AbortSignal;
  readonly revision: string;
  body: string;
  outcome?: Outcome;
}

function confirmation(data: unknown, preview: boolean, revision: string): Outcome {
  if (!record(data) || !label(data["revision"])) return { kind: preview ? "failed" : "unconfirmed" };
  if (!preview) return { kind: "saved" };
  if (data["revision"] !== revision) return { kind: "conflict" };
  return isPreview(data) ? { kind: "review", preview: data } : { kind: "failed" };
}

async function result(response: Response, preview: boolean, revision: string): Promise<Outcome> {
  if (denied(response)) return { kind: "denied" };
  if (response.status === 409) {
    const body = await json(response);
    return { kind: record(body) && body["code"] === "archive_policy_unavailable" ? "policy" : "conflict" };
  }
  if ([400, 413, 415, 422].includes(response.status)) return { kind: "invalid" };
  return confirmation(response.ok ? await json(response) : null, preview, revision);
}

const submit: Mutation<Submission, void> = {
  owner: host,
  record: () => key,
  async write(input, { request, session, signal: lifetime }) {
    if (session.access.role !== "admin") {
      input.outcome = { kind: "denied" };
      return;
    }
    const { operation, signal, body, revision } = input;
    const preview = operation === "preview";
    const response = await request(preview ? `${path}/preview` : path, {
      method: preview ? "POST" : "PUT",
      signal,
      body,
      redirect: "error",
      headers: { "Content-Type": "application/json", "X-Filament-If-Profile": session.access.profile },
    });
    const outcome = await result(response, preview, revision);
    if (!signal.aborted && !lifetime.aborted) input.outcome = outcome;
  },
};

export async function send(
  runtime: BrowserRuntime,
  operation: Operation,
  edit: Edit,
  signal: AbortSignal,
): Promise<Outcome> {
  const input: Submission = { operation, signal, revision: edit.revision, body: JSON.stringify(edit) };
  const failure: Outcome = { kind: operation === "preview" ? "failed" : "unconfirmed" };
  try {
    await runtime.mutate(submit, input);
    return input.outcome ?? failure;
  } catch {
    return failure;
  } finally {
    // Query Core retains completed inputs and results. Keep neither private document there.
    input.body = "";
    delete input.outcome;
  }
}
