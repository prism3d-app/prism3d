import type { Mutation, RequestContext, Resource } from "@prism3d/shared/runtime";
import * as z from "zod/mini";

export type PrinterId = string;
export type EntryId = string;
export type ProfileId = string;

const printer = z.object({
  id: z.string(),
  name: z.string(),
  model: z.nullable(z.string()),
  location: z.nullable(z.string()),
});
const draft = {
  work: z.string(),
  performed_on: z.iso.date(),
  part: z.nullable(z.string()),
  note: z.nullable(z.string()),
};
const entry = z.object({
  ...draft,
  id: z.string(),
  printer_id: z.string(),
  author_id: z.string(),
  logged_at: z.iso.datetime({ offset: true }),
  can_correct: z.boolean(),
});
const log = z.object({ printers: z.array(printer), entries: z.array(entry) });
const profileName = z.object({ name: z.string() });

export type Printer = Readonly<z.infer<typeof printer>>;
export type Entry = Readonly<z.infer<typeof entry>>;
export type Draft = Pick<Entry, keyof typeof draft>;
export interface Log {
  readonly printers: readonly Printer[];
  readonly entries: readonly Entry[];
}

type Denied = "signed_out" | "forbidden" | "maintenance_access_changed";
export type LogAnswer = { readonly status: "ready"; readonly log: Log } | { readonly status: Denied };
export type WriteResult = "saved" | "missing" | "invalid" | "failed" | Denied;

const owner = { id: "printers" };
const path = "maintenance";

function accessHeaders({ session }: RequestContext) {
  const { profile, version } = session.access;
  return { "X-Prism3D-If-Maintenance-Access": `${profile}:${version}` };
}

const accessFailure: Partial<Record<number, Denied>> = {
  401: "signed_out",
  403: "forbidden",
  409: "maintenance_access_changed",
};
const writeFailure: Partial<Record<number, WriteResult>> = {
  ...accessFailure,
  400: "invalid",
  422: "invalid",
  404: "missing",
};

export const logResource: Resource<LogAnswer> = {
  owner,
  key: [path],
  oneVisit: true,
  staleTime: 0,
  async read(context) {
    const response = await context.request(path, { headers: accessHeaders(context) });
    const denied = accessFailure[response.status];
    if (denied) return { status: denied };
    if (!response.ok) throw new Error("Maintenance log unavailable");
    return { status: "ready", log: log.parse(await response.json()) };
  },
};

export type Change =
  | { readonly kind: "add"; readonly printer: PrinterId; readonly draft: Draft }
  | { readonly kind: "correct"; readonly entry: Entry; readonly draft: Draft }
  | { readonly kind: "remove"; readonly entry: Entry };

const method = { add: "POST", correct: "PUT", remove: "DELETE" } as const;

export const changeLog: Mutation<Change, WriteResult> = {
  owner,
  transient: true,
  record: (change) => [path, change.kind === "add" ? change.printer : change.entry.id],
  async write(change, context) {
    const printerId = encodeURIComponent(change.kind === "add" ? change.printer : change.entry.printer_id);
    const target = `${printerId}/${path}`;
    const url = change.kind === "add" ? target : `${target}/${encodeURIComponent(change.entry.id)}`;
    const response = await context.request(url, {
      method: method[change.kind],
      headers: { ...accessHeaders(context), "Content-Type": "application/json" },
      ...(change.kind === "remove" ? {} : { body: JSON.stringify(change.draft) }),
    });
    return response.ok ? "saved" : (writeFailure[response.status] ?? "failed");
  },
  effects(result, _input, cache) {
    if (result === "saved" || result === "missing") cache.invalidate(logResource.key);
    if (result === "signed_out" || result === "maintenance_access_changed") {
      cache.replace(logResource, { status: result });
    }
    if (result === "forbidden") cache.invalidate(logResource.key);
  },
};

async function person(profile: ProfileId, { request, signal }: RequestContext) {
  try {
    const response = await request(`people/${encodeURIComponent(profile)}/name`);
    if (!response.ok) return undefined;
    return profileName.parse(await response.json()).name;
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

export function namesResource(profiles: readonly ProfileId[]): Resource<ReadonlyMap<ProfileId, string>> {
  return {
    owner: { id: "host" },
    key: ["maintenance-authors", profiles],
    oneVisit: true,
    async read(context) {
      const names = await Promise.all(profiles.map(async (id) => [id, await person(id, context)] as const));
      return new Map(names.flatMap(([id, name]) => (name ? [[id, name]] : [])));
    },
  };
}
