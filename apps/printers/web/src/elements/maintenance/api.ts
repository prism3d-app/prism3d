import type { Mutation, RequestContext, Resource } from "@prism3d/shared/runtime";
import * as z from "zod/mini";
import { maintenanceAccess } from "../../fleet-data/maintenance";
import { maintenanceDueKey, maintenanceLogKey, printersOwner } from "../../fleet-data/resources";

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
  task_id: z.nullable(z.string()),
  can_correct: z.boolean(),
});
const taskFields = {
  work: z.string(),
  part: z.nullable(z.string()),
  interval_count: z.int(),
  interval_unit: z.enum(["days", "weeks", "months", "years"]),
};
const task = z.object({
  ...taskFields,
  id: z.string(),
  printer_id: z.string(),
  created_on: z.iso.date(),
  last_done_on: z.nullable(z.iso.date()),
  due_on: z.nullable(z.iso.date()),
  enabled: z.boolean(),
});
const log = z.object({
  printers: z.array(printer),
  entries: z.array(entry),
  tasks: z.array(task),
  today: z.iso.date(),
});
const profileName = z.object({ name: z.string() });

export type Printer = Readonly<z.infer<typeof printer>>;
export type Entry = Readonly<z.infer<typeof entry>>;
export type Draft = Pick<Entry, keyof typeof draft>;
export type Task = Readonly<z.infer<typeof task>>;
export type TaskDraft = Pick<Task, keyof typeof taskFields>;
export interface Log {
  readonly printers: readonly Printer[];
  readonly entries: readonly Entry[];
  readonly tasks: readonly Task[];
  readonly today: string;
}

type Denied = "signed_out" | "forbidden" | "maintenance_access_changed";
export type LogAnswer = { readonly status: "ready"; readonly log: Log } | { readonly status: Denied };
export type WriteResult = "saved" | "missing" | "invalid" | "failed" | "task_off" | Denied;
export type ChangeResult = WriteResult | { readonly entry: EntryId };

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
  owner: printersOwner,
  key: maintenanceLogKey,
  oneVisit: true,
  staleTime: 0,
  async read(context) {
    const response = await context.request("maintenance", { headers: maintenanceAccess(context) });
    const denied = accessFailure[response.status];
    if (denied) return { status: denied };
    if (!response.ok) throw new Error("Maintenance log unavailable");
    return { status: "ready", log: log.parse(await response.json()) };
  },
};

export type Change =
  | { readonly kind: "add"; readonly printer: PrinterId; readonly draft: Draft }
  | { readonly kind: "correct"; readonly entry: Entry; readonly draft: Draft }
  | { readonly kind: "remove"; readonly entry: Entry }
  | {
      readonly kind: "add-task";
      readonly printer: PrinterId;
      readonly task: TaskDraft;
      readonly lastDone: string | null;
    }
  | { readonly kind: "edit-task"; readonly task: Task; readonly draft: TaskDraft; readonly enabled: boolean }
  | { readonly kind: "remove-task" | "complete"; readonly task: Task };

type Write = readonly [url: string, method: string, body?: object];

function endpoint(change: Change): Write {
  switch (change.kind) {
    case "add":
      return [`${encodeURIComponent(change.printer)}/maintenance`, "POST", change.draft];
    case "correct":
      return [entryPath(change.entry), "PUT", change.draft];
    case "remove":
      return [entryPath(change.entry), "DELETE"];
    case "add-task":
      return [
        `${encodeURIComponent(change.printer)}/maintenance-tasks`,
        "POST",
        { task: change.task, last_done_on: change.lastDone },
      ];
    case "edit-task":
      return [taskPath(change.task), "PUT", { task: change.draft, enabled: change.enabled }];
    case "remove-task":
      return [taskPath(change.task), "DELETE"];
    case "complete":
      return [`${taskPath(change.task)}/complete`, "POST"];
    default:
      return change satisfies never;
  }
}

function entryPath(entry: Entry) {
  return `${encodeURIComponent(entry.printer_id)}/maintenance/${encodeURIComponent(entry.id)}`;
}

function taskPath(task: Task) {
  return `${encodeURIComponent(task.printer_id)}/maintenance-tasks/${encodeURIComponent(task.id)}`;
}

function printerId(change: Change): PrinterId {
  if ("printer" in change) return change.printer;
  return "entry" in change ? change.entry.printer_id : change.task.printer_id;
}

export const changeLog: Mutation<Change, ChangeResult> = {
  owner: printersOwner,
  transient: true,
  record: (change) => [...maintenanceLogKey, printerId(change)],
  async write(change, context) {
    const [url, method, body] = endpoint(change);
    const response = await context.request(url, {
      method,
      headers: { ...maintenanceAccess(context), "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (response.ok) return change.kind === "complete" ? { entry: z.string().parse(await response.json()) } : "saved";
    if (change.kind === "complete" && response.status === 422) return "task_off";
    return writeFailure[response.status] ?? "failed";
  },
  effects(result, _input, cache) {
    if (typeof result !== "string" || result === "saved" || result === "missing" || result === "task_off") {
      cache.invalidate(logResource.key, maintenanceDueKey);
    }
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
