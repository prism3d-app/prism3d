import type { Mutation, RequestContext, Resource } from "@prism3d/shared/runtime";
import * as z from "zod/mini";
import { maintenanceAccess } from "../../fleet-data/maintenance";
import { detailsKey, inventoryKey } from "../../fleet-data/parts";
import { maintenanceDueKey, maintenanceLogKey, printersOwner } from "../../fleet-data/resources";
import { type Draft, type Entry, type Log, logSchema, type Task, type TaskDraft } from "./wire";

export type { Draft, Entry, Log, Printer, PrintHours, Task, TaskDraft } from "./wire";

export type PrinterId = string;
export type EntryId = string;
export type ProfileId = string;
export type PrintSeconds = number;

const profileName = z.object({ name: z.string() });

export type HoursDraft =
  { readonly source: "reported" } | { readonly source: "manual"; readonly seconds: PrintSeconds };

export function visibleProfiles(log: Log | undefined, selected: PrinterId | null): ProfileId[] {
  const entries = log?.entries.filter((entry) => selected === null || entry.printer_id === selected) ?? [];
  const ids = new Set(entries.map((entry) => entry.author_id));
  const enteredBy = log?.printers.find(({ id }) => id === selected)?.print_hours.baseline_by;
  if (enteredBy) ids.add(enteredBy);
  return [...ids].sort();
}

type Denied = "signed_out" | "forbidden" | "maintenance_access_changed";
export type LogAnswer = { readonly status: "ready"; readonly log: Log } | { readonly status: Denied };
export type WriteResult =
  "saved" | "missing" | "invalid" | "failed" | "task_off" | "maintenance_hours_required" | Denied;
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
    return { status: "ready", log: logSchema.parse(await response.json()) };
  },
};

export type Change =
  | { readonly kind: "set-hours"; readonly printer: PrinterId; readonly draft: HoursDraft }
  | { readonly kind: "set-recommendations"; readonly printer: PrinterId; readonly enabled: boolean }
  | { readonly kind: "add"; readonly printer: PrinterId; readonly draft: Draft }
  | { readonly kind: "correct"; readonly entry: Entry; readonly draft: Draft; readonly stockPartId?: string }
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
    case "set-hours":
      return [`${encodeURIComponent(change.printer)}/maintenance-hours`, "PUT", change.draft];
    case "set-recommendations":
      return [`${encodeURIComponent(change.printer)}/maintenance-recommendations`, "PUT", { enabled: change.enabled }];
    case "add":
      return [`${encodeURIComponent(change.printer)}/maintenance`, "POST", change.draft];
    case "correct":
      return [entryPath(change.entry), "PUT", { ...change.draft, stock_part_id: change.stockPartId }];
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

async function refusal(response: Response, change: Change): Promise<WriteResult> {
  if (response.status === 422) {
    if (change.kind === "complete") return "task_off";
    if (change.kind === "add-task" || change.kind === "edit-task") {
      const reason = z.object({ code: z.literal("maintenance_hours_required") });
      if (reason.safeParse(await response.json().catch(() => null)).success) return "maintenance_hours_required";
    }
  }
  return writeFailure[response.status] ?? "failed";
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
    return refusal(response, change);
  },
  effects(result, change, cache) {
    if (typeof result !== "string" || result === "saved" || result === "missing" || result === "task_off") {
      cache.invalidate(logResource.key, maintenanceDueKey);
    }
    if (result === "saved" && (change.kind === "remove" || (change.kind === "correct" && change.stockPartId))) {
      cache.invalidate(inventoryKey, detailsKey);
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
