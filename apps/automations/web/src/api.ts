import type { Mutation, RequestContext, Resource } from "@prism3d/shared/runtime";
import type { ZodMiniType } from "zod/mini";
import { type Command, changed, type Draft, type Failure, history, list, preview, refusal, valid } from "./contract";

const owner = { id: "automations" };
type Result<T> = { ok: true; value: T } | { ok: false; code: Failure };

async function post<T>(
  context: RequestContext,
  body: unknown,
  schema: ZodMiniType<T>,
  signal: AbortSignal,
): Promise<Result<T>> {
  if (context.session.access.role !== "admin") return { ok: false, code: "Forbidden" };
  try {
    const response = await context.request("editor", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (response.status === 401 || response.status === 403) return { ok: false, code: "Forbidden" };
    const data: unknown = await response.json();
    if (!response.ok) return { ok: false, code: refusal.safeParse(data).data?.code ?? "Unavailable" };
    const parsed = schema.safeParse(data);
    if (parsed.success) return { ok: true, value: parsed.data };
  } catch {
    signal.throwIfAborted();
  }
  return { ok: false, code: "Unavailable" };
}

function read<T>(operation: "List" | "History", schema: ZodMiniType<T>): Resource<Result<T>> {
  return {
    owner,
    key: [operation],
    oneVisit: true,
    reportRefreshing: true,
    read: (context) => post(context, operation, schema, context.signal),
  };
}

export const workshop = read("List", list);
export const records = read("History", history);

interface Submission {
  readonly command: Command;
  readonly signal: AbortSignal;
}

export const change: Mutation<Submission, Result<"Changed">> = {
  owner,
  record: ({ command }) => [
    "rule",
    ("Save" in command ? command.Save : "Delete" in command ? command.Delete : command.SetMode).id,
  ],
  write: ({ command, signal }, context) => post(context, command, changed, signal),
  effects(result, _, cache) {
    if (result.ok || result.code === "Conflict") cache.invalidate(workshop.key, records.key);
  },
};

export function simulate(draft: Draft, stage: "Validate" | "Preview") {
  return {
    owner,
    key: [stage, draft],
    oneVisit: true,
    read: (context: RequestContext) =>
      stage === "Validate"
        ? post(context, { Validate: draft }, valid, context.signal)
        : post(context, { Preview: draft }, preview, context.signal),
  };
}
