import type { BrowserRuntime, Mutation, Resource, Session } from "@prism3d/shared/runtime";
import { host, json, record, SettingsReadError, text } from "../sign-in/session";

const PATH = "settings/notifications";
// Also invalidates app-specific projections of the same Host summaries.
const key = [PATH];

export interface Destination {
  readonly id: string;
  readonly revision: string;
  readonly name: string;
  readonly provider: "ntfy" | "home_assistant";
  readonly enabled: boolean;
  readonly needs_relink: boolean;
}

export interface Overview {
  readonly source_revision: string | null;
  readonly destinations: readonly Destination[];
}

export type Target =
  | { provider: "ntfy"; server: string; topic: string; token?: string }
  | { provider: "home_assistant"; source_revision: string; service?: string };

export type Edit =
  | { action: "add"; name: string; enabled: false; target: Target }
  | { action: "enable"; id: string; revision: string; enabled: boolean }
  | { action: "remove"; id: string; revision: string };

function identifier(value: unknown): value is string {
  return text(value) && value.trim().length > 0;
}

function providerName(value: unknown): value is Destination["provider"] {
  return value === "ntfy" || value === "home_assistant";
}

function summary(value: unknown): Destination {
  if (!record(value)) throw new SettingsReadError(502);
  const { id, revision, name, provider, enabled, needs_relink } = value;
  if (
    !identifier(id) ||
    !identifier(revision) ||
    !identifier(name) ||
    !providerName(provider) ||
    typeof enabled !== "boolean" ||
    typeof needs_relink !== "boolean"
  )
    throw new SettingsReadError(502);
  return { id, revision, name, provider, enabled, needs_relink };
}

function denied(response: Response) {
  return [401, 403].includes(response.status) || response.headers.get("X-Filament-Access") === "denied";
}

function decode(data: unknown): Overview {
  if (!record(data)) throw new SettingsReadError(502);
  const { source_revision, destinations } = data;
  if (!(source_revision === null || identifier(source_revision)) || !Array.isArray(destinations)) {
    throw new SettingsReadError(502);
  }
  const rows = destinations.map(summary);
  if (new Set(rows.map(({ id }) => id)).size !== rows.length) throw new SettingsReadError(502);
  return { source_revision, destinations: rows };
}

export function overview(expected: Session): Resource<Overview> {
  return {
    owner: host,
    key,
    oneVisit: true,
    reportRefreshing: true,
    async read({ session, request }) {
      // Session replacement can reattach a reader before the old visit disconnects.
      if (session !== expected || session.access.role !== "admin") throw new SettingsReadError(403);
      const response = await request(PATH, {
        redirect: "error",
        headers: { "X-Filament-If-Profile": session.access.profile },
      });
      if (denied(response)) throw new SettingsReadError(403);
      if (!response.ok) throw new SettingsReadError(response.status);
      return decode(await json(response));
    },
  };
}

export type Outcome = "saved" | "denied" | "invalid" | "key" | "conflict" | "unconfirmed";

async function result(response: Response): Promise<Outcome> {
  if (denied(response)) return "denied";
  if (response.status === 204) return "saved";
  if (response.status === 409) {
    const data = await json(response);
    return record(data) && data["code"] === "notification_key_unavailable" ? "key" : "conflict";
  }
  return [400, 413, 415, 422].includes(response.status) ? "invalid" : "unconfirmed";
}

interface Submission {
  body: string;
  readonly signal: AbortSignal;
}

const mutation: Mutation<Submission, Outcome> = {
  owner: host,
  record: () => key,
  async write(input, { request, session }) {
    if (session.access.role !== "admin") return "denied";
    const response = request(PATH, {
      method: "PUT",
      body: input.body,
      signal: input.signal,
      redirect: "error",
      headers: { "Content-Type": "application/json", "X-Filament-If-Profile": session.access.profile },
    });
    input.body = "";
    return response.then(result, () => "unconfirmed");
  },
  effects(outcome, _, cache) {
    if (outcome === "saved" || outcome === "conflict" || outcome === "unconfirmed") cache.invalidate(key);
  },
};

export async function save(runtime: BrowserRuntime, edit: Edit, signal: AbortSignal): Promise<Outcome> {
  const input = { body: JSON.stringify(edit), signal };
  try {
    return await runtime.mutate(mutation, input);
  } catch {
    return "unconfirmed";
  } finally {
    // Query Core retains inputs even for cancelled or refused mutations.
    input.body = "";
  }
}
