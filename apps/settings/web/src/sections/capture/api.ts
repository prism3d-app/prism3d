import type { BrowserRuntime, Mutation, Resource, Session } from "@prism3d/shared/runtime";
import { host, json, listOf, record, SettingsReadError, text } from "../sign-in/session";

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
  readonly assignments: readonly { readonly profile: ProfileId }[];
  readonly devices: readonly unknown[];
  readonly series: readonly unknown[];
}
export interface Capture {
  readonly edit: Edit;
  readonly phases: readonly Phase[];
  readonly purposes: readonly Purpose[];
  readonly presets: readonly Schedule[];
  readonly channels: readonly unknown[];
}
export interface Preview {
  readonly channels: number;
  readonly preserved: number;
  readonly rules: number;
}

const path = "settings/capture";
const key = ["settings", "capture"];
// The wire representation is a non-zero unsigned 32-bit count of seconds.
export const MAX_SECONDS = 4_294_967_295;
const label = (v: unknown): v is string => text(v) && v.trim() !== "";
const phase = (v: unknown): v is Phase => text(v) && Object.hasOwn(phases, v);
const purpose = (v: unknown): v is Purpose => text(v) && Object.hasOwn(purposes, v);

function sampling(v: unknown): v is Sampling {
  if (!record(v)) return v === "off" || v === "on_change" || v === "full";
  const seconds = v["interval_seconds"];
  return typeof seconds === "number" && Number.isInteger(seconds) && seconds > 0 && seconds <= MAX_SECONDS;
}

function cell(v: unknown): v is Cell {
  return record(v) && phase(v["phase"]) && purpose(v["purpose"]) && sampling(v["sampling"]);
}

function schedule(v: unknown): v is Schedule {
  return record(v) && label(v["name"]) && listOf(v["schedule"], cell);
}

function profile(v: unknown): v is Profile {
  return record(v) && label(v["id"]) && schedule(v);
}

// Keep the complete edit, including opaque overrides and extensions owned by other panels.
function editable(v: unknown): v is Edit {
  return (
    record(v) &&
    label(v["revision"]) &&
    listOf(v["workshop"], cell) &&
    listOf(v["profiles"], profile) &&
    listOf(v["assignments"], record) &&
    v["assignments"].every((row) => label(row["profile"])) &&
    listOf(v["devices"], record) &&
    listOf(v["series"], record)
  );
}

function valid(v: unknown): v is Capture {
  return (
    record(v) &&
    editable(v["edit"]) &&
    listOf(v["phases"], phase) &&
    listOf(v["purposes"], purpose) &&
    listOf(v["presets"], schedule) &&
    listOf(v["channels"], record)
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
  | { readonly kind: "denied" | "conflict" | "invalid" | "failed" | "unconfirmed" | "saved" };

function collectRules(changes: unknown, rules: Set<string>) {
  if (!listOf(changes, record)) return false;
  for (const change of changes) {
    if (!listOf(change["rules"], record)) return false;
    for (const rule of change["rules"]) {
      if (!label(rule["rule"])) return false;
      rules.add(rule["rule"]);
    }
  }
  return true;
}

function previewResult(data: Record<string, unknown>, revision: string): Outcome {
  if (data["revision"] !== revision) return { kind: "conflict" };
  const { impacts, preserved } = data;
  if (!listOf(impacts, record) || !listOf(preserved, record)) return { kind: "failed" };
  const rules = new Set<string>();
  if (!impacts.every((impact) => collectRules(impact["changes"], rules))) return { kind: "failed" };
  return { kind: "review", preview: { channels: impacts.length, preserved: preserved.length, rules: rules.size } };
}

interface Submission {
  readonly operation: Operation;
  readonly signal: AbortSignal;
  readonly revision: string;
  body: string;
}

async function result(response: Response, preview: boolean, revision: string): Promise<Outcome> {
  if (denied(response)) return { kind: "denied" };
  if (response.status === 409) return { kind: "conflict" };
  if ([400, 413, 415, 422].includes(response.status)) return { kind: "invalid" };
  const data = response.ok ? await json(response) : null;
  if (!record(data) || !label(data["revision"])) return { kind: preview ? "failed" : "unconfirmed" };
  return preview ? previewResult(data, revision) : { kind: "saved" };
}

const submit: Mutation<Submission, Outcome> = {
  owner: host,
  record: () => key,
  async write({ operation, signal, body, revision }, { request, session }) {
    if (session.access.role !== "admin") return { kind: "denied" };
    const preview = operation === "preview";
    const response = await request(preview ? `${path}/preview` : path, {
      method: preview ? "POST" : "PUT",
      signal,
      body,
      redirect: "error",
      headers: { "Content-Type": "application/json", "X-Filament-If-Profile": session.access.profile },
    });
    return result(response, preview, revision);
  },
};

export async function send(
  runtime: BrowserRuntime,
  operation: Operation,
  edit: Edit,
  signal: AbortSignal,
): Promise<Outcome> {
  const input = { operation, signal, revision: edit.revision, body: JSON.stringify(edit) };
  try {
    return await runtime.mutate(submit, input);
  } catch {
    return { kind: operation === "preview" ? "failed" : "unconfirmed" };
  } finally {
    // Query Core retains completed inputs, even for a refused or cancelled edit.
    input.body = "";
  }
}
