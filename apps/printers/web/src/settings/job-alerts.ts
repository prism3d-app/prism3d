import type { Mutation, RequestContext, Resource } from "@prism3d/shared/runtime";
import { record, text } from "../fleet-data/wire";
import { type JobProgress, progress, progressChanged } from "./job-progress";
import { SettingUnavailable } from "./preferences";
import { host, printers } from "./view";

// Machines bounds the fan-out and each template before substituting the printer label.
export const MAX_RECIPIENTS = 16;
export const TEMPLATE_BYTES = 512;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const POLICY = "job-alerts";
const SUMMARIES = "settings/notifications";

export const events = ["started", "failed", "finished"] as const;
export type PrintEvent = (typeof events)[number];

export interface Selection {
  readonly id: string;
  readonly revision: string;
}

export interface Recipient extends Selection {
  readonly name: string;
  readonly provider: "ntfy" | "home_assistant";
  readonly enabled: boolean;
  readonly needs_relink: boolean;
}

export interface JobAlerts extends Readonly<Record<PrintEvent, string | null>> {
  readonly revision: string;
  readonly destinations: readonly Selection[];
  readonly photos: readonly Selection[];
  readonly photo_destinations: readonly Selection[];
  readonly progress: JobProgress;
  readonly plate_check_enabled: boolean;
}

export function validTemplate(value: string, additional?: string) {
  const text = value.replace("{printer}", "");
  return (
    /\P{White_Space}/u.test(value) &&
    !/[\p{Cc}\p{Cs}]/u.test(value) &&
    !/[{}]/.test(additional ? text.replace(additional, "") : text) &&
    new TextEncoder().encode(value).length <= TEMPLATE_BYTES
  );
}

export function uuid(value: unknown): value is string {
  return text(value) && UUID.test(value);
}

export function selection(value: unknown): Selection {
  if (!record(value) || !uuid(value["id"]) || !uuid(value["revision"])) throw new Error("Invalid destination");
  return { id: value["id"], revision: value["revision"] };
}

function recipient(value: unknown): Recipient {
  if (!record(value)) throw new Error("Invalid summary");
  const { name, provider, enabled, needs_relink } = value;
  if (!text(name) || !name.trim()) throw new Error("Missing destination name");
  if (provider !== "ntfy" && provider !== "home_assistant") throw new Error("Unknown destination provider");
  if (typeof enabled !== "boolean" || typeof needs_relink !== "boolean") throw new Error("Invalid destination state");
  return { ...selection(value), name, provider, enabled, needs_relink };
}

function destinations<T extends Selection>(data: unknown, decode: (value: unknown) => T) {
  if (!record(data) || !Array.isArray(data["destinations"])) throw new Error("Missing destinations");
  return destinationList(data["destinations"], decode);
}

function destinationList<T extends Selection>(data: unknown, decode: (value: unknown) => T) {
  if (!Array.isArray(data)) throw new Error("Missing destinations");
  const list = data.map(decode);
  if (new Set(list.map(({ id }) => id)).size !== list.length) throw new Error("Duplicate destination");
  return list;
}

function template(value: unknown) {
  if (value === null || (text(value) && validTemplate(value))) return value;
  throw new Error("Invalid template");
}

async function policy(response: Response): Promise<JobAlerts> {
  const data: unknown = await response.json();
  const selected = destinations(data, selection);
  if (!record(data) || !uuid(data["revision"]) || selected.length > MAX_RECIPIENTS) throw new Error("Invalid policy");
  const plateCheck = data["plate_check_enabled"];
  if (typeof plateCheck !== "boolean") throw new Error("Invalid plate check choice");
  return {
    revision: data["revision"],
    destinations: selected,
    started: template(data["started"]),
    failed: template(data["failed"]),
    finished: template(data["finished"]),
    photos: destinationList(data["photos"], selection),
    photo_destinations: destinationList(data["photo_destinations"], selection),
    progress: progress(data["progress"]),
    plate_check_enabled: plateCheck,
  };
}

async function read(context: RequestContext, path: string) {
  if (context.session.access.role !== "admin") throw new SettingUnavailable(403);
  const response = await context.request(path);
  if (response.status === 401 || response.status === 403) throw new SettingUnavailable(response.status);
  if (response.status === 404 && path === POLICY) return null;
  if (!response.ok) throw new Error("Could not read job alert settings");
  return response;
}

export const jobAlerts: Resource<JobAlerts | null> = {
  owner: printers,
  key: [POLICY],
  oneVisit: true,
  reportRefreshing: true,
  async read(context) {
    const response = await read(context, POLICY);
    return response && policy(response);
  },
};

export const recipients: Resource<readonly Recipient[]> = {
  owner: host,
  key: [SUMMARIES, "printer-recipients"],
  oneVisit: true,
  reportRefreshing: true,
  async read(context) {
    const response = await read(context, SUMMARIES);
    return destinations(await response?.json(), recipient);
  },
};

export function selectable(row: Recipient) {
  return row.enabled && !row.needs_relink;
}

export function exact(row: Selection, other: Selection) {
  return row.id === other.id && row.revision === other.revision;
}

export function selectDestinations(draft: JobAlerts, destinations: readonly Selection[]): JobAlerts {
  return {
    ...draft,
    destinations,
    photos: draft.photos.filter((photo) => destinations.some((target) => exact(target, photo))),
  };
}

export function unavailable(draft: Pick<JobAlerts, "destinations">, list: readonly Recipient[]) {
  return draft.destinations.filter((item) => !list.some((row) => exact(row, item) && selectable(row)));
}

export function changed(before: JobAlerts, after: JobAlerts) {
  return (
    events.some((event) => before[event] !== after[event]) ||
    before.plate_check_enabled !== after.plate_check_enabled ||
    selectionChanged(before.destinations, after.destinations) ||
    selectionChanged(before.photos, after.photos) ||
    progressChanged(before.progress, after.progress)
  );
}

function selectionChanged(before: readonly Selection[], after: readonly Selection[]) {
  return before.length !== after.length || before.some((row) => !after.some((item) => exact(row, item)));
}

type SaveResult = { status: "saved"; data: JobAlerts } | { status: "conflict" | "invalid" | "unconfirmed" };

export const saveJobAlerts: Mutation<JobAlerts, SaveResult> = {
  owner: printers,
  record: () => jobAlerts.key,
  async write(input, context) {
    const { photo_destinations: _eligible, ...policyEdit } = input;
    const response = await context.request(POLICY, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(policyEdit),
    });
    if (response.status === 401 || response.status === 403) throw new SettingUnavailable(response.status);
    if (response.status === 409) return { status: "conflict" };
    if (response.status === 422) return { status: "invalid" };
    if (!response.ok) return { status: "unconfirmed" };
    const data = await policy(response);
    if (data.revision === input.revision || changed(input, data)) return { status: "unconfirmed" };
    return { status: "saved", data };
  },
  effects(result, _, cache) {
    if (result.status === "saved") cache.replace(jobAlerts, result.data);
  },
};
