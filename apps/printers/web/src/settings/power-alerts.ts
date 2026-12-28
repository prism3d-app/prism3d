import type { Mutation, Resource } from "@prism3d/shared/runtime";
import { record, text } from "../fleet-data/wire";
import { exact, MAX_RECIPIENTS, type Selection, selection, uuid, validTemplate } from "./job-alerts";
import { SettingUnavailable } from "./preferences";
import { printers } from "./view";

const PATH = "power-alerts";
export const WATTS = "{watts}";
export const DEFAULT_MESSAGE = "{printer} is using {watts} W.";

export interface Configuration {
  readonly binding: string;
  readonly source_revision: string;
  readonly threshold: number;
  readonly destinations: readonly Selection[];
  readonly message: string;
}

interface Policy extends Configuration {
  readonly printer_id: string;
  readonly revision: string;
  readonly enabled: boolean;
}

interface Meter {
  readonly binding: string;
  readonly source_revision: string | null;
  readonly name: string;
  readonly fresh: boolean;
}

export interface PrinterPower {
  readonly id: string;
  readonly name: string;
  readonly meter: Meter | null;
  readonly policy: Policy | null;
}

export function validThreshold(value: number) {
  return Number.isFinite(value) && value >= 0;
}

function config(value: Record<string, unknown>): Configuration {
  const { binding, source_revision, threshold, message } = value;
  if (
    !uuid(binding) ||
    !uuid(source_revision) ||
    typeof threshold !== "number" ||
    !validThreshold(threshold) ||
    !text(message) ||
    !validTemplate(message, WATTS)
  )
    throw new Error("Invalid power alert");
  return { binding, source_revision, threshold, destinations: targets(value["destinations"]), message };
}

function targets(value: unknown) {
  if (!Array.isArray(value)) throw new Error("Missing destinations");
  const destinations = value.map(selection);
  if (
    !destinations.length ||
    destinations.length > MAX_RECIPIENTS ||
    new Set(destinations.map(({ id }) => id)).size !== destinations.length
  )
    throw new Error("Invalid destinations");
  return destinations;
}

function policy(value: unknown): Policy {
  if (!record(value)) throw new Error("Invalid power alert");
  const { printer_id, revision, enabled } = value;
  if (!uuid(printer_id) || !uuid(revision) || typeof enabled !== "boolean") throw new Error("Invalid power policy");
  return { printer_id, revision, enabled, ...config(value) };
}

function meter(value: unknown): Meter | null {
  if (value === null) return null;
  if (!record(value)) throw new Error("Invalid meter");
  const { binding, source_revision, name, fresh } = value;
  if (
    !uuid(binding) ||
    !(source_revision === null || uuid(source_revision)) ||
    !text(name) ||
    typeof fresh !== "boolean"
  )
    throw new Error("Invalid meter");
  return { binding, source_revision, name, fresh };
}

function printer(value: unknown): PrinterPower {
  if (!record(value) || !uuid(value["id"]) || !text(value["name"])) throw new Error("Invalid printer");
  const saved = value["policy"] === null ? null : policy(value["policy"]);
  if (saved && saved.printer_id !== value["id"]) throw new Error("Policy belongs to another printer");
  return { id: value["id"], name: value["name"], meter: meter(value["meter"]), policy: saved };
}

export const powerAlerts: Resource<readonly PrinterPower[] | null> = {
  owner: printers,
  key: [PATH],
  oneVisit: true,
  reportRefreshing: true,
  async read(context) {
    if (context.session.access.role !== "admin") throw new SettingUnavailable(403);
    const response = await context.request(PATH);
    if (response.status === 401 || response.status === 403) throw new SettingUnavailable(response.status);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("Power alert settings unavailable");
    const value: unknown = await response.json();
    if (!Array.isArray(value)) throw new Error("Missing printers");
    return value.map(printer);
  },
};

export interface PowerEdit {
  readonly id: string;
  readonly revision: string | null;
  readonly configuration: Configuration | null;
}

type Result = { status: "saved"; policy: Policy } | { status: "conflict" | "invalid" | "unconfirmed" };

function matches(saved: Policy, config: Configuration) {
  return (
    saved.binding === config.binding &&
    saved.source_revision === config.source_revision &&
    saved.threshold === config.threshold &&
    saved.message === config.message &&
    saved.destinations.length === config.destinations.length &&
    config.destinations.every((item) => saved.destinations.some((row) => exact(item, row)))
  );
}

function confirmed(saved: Policy, { id, revision, configuration }: PowerEdit) {
  return (
    saved.printer_id === id &&
    saved.revision !== revision &&
    saved.enabled === !!configuration &&
    (!configuration || matches(saved, configuration))
  );
}

export const savePowerAlert: Mutation<PowerEdit, Result> = {
  owner: printers,
  record: () => powerAlerts.key,
  async write(input, context) {
    const { id, revision, configuration } = input;
    const response = await context.request(`${PATH}/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revision, configuration }),
    });
    if (response.status === 401 || response.status === 403) throw new SettingUnavailable(response.status);
    if (response.status === 409) return { status: "conflict" };
    if (response.status === 422) return { status: "invalid" };
    if (!response.ok) return { status: "unconfirmed" };
    const saved = policy(await response.json());
    return confirmed(saved, input) ? { status: "saved", policy: saved } : { status: "unconfirmed" };
  },
  effects(result, _, cache) {
    if (result.status === "saved") cache.invalidate(powerAlerts.key);
  },
};
