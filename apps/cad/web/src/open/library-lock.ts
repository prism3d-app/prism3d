import type { BrowserRuntime, RequestContext } from "@prism3d/shared/runtime";
import type { SavedDesign } from "./saved-design";

const LIMIT = 10_000;

const fileOf = ({ projectId, fileId }: SavedDesign) =>
  `library/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/lock`;

/** One request at a time for each file, and undefined when there was no answer. */
async function ask<T>(
  runtime: BrowserRuntime,
  [owner, path]: readonly [owner: string, path: string],
  read: (response: Response) => Promise<T>,
  method = "GET",
) {
  const write = async (_: undefined, { request }: RequestContext) =>
    read(await request(path, { method, signal: AbortSignal.timeout(LIMIT) }));
  try {
    return await runtime.mutate({ owner: { id: owner }, record: () => ["cad-lock", path], write }, undefined);
  } catch {
    return undefined;
  }
}

const json = (response: Response): Promise<Record<string, unknown> | null> => response.json().catch(() => null);
const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/** `ours`, the profile that has it instead, or undefined when Library does not say. */
export function takeLock(runtime: BrowserRuntime, saved: SavedDesign, session: string) {
  return ask(
    runtime,
    ["projects", `${fileOf(saved)}/${session}`],
    async (response): Promise<"ours" | { by: string } | undefined> => {
      if (response.ok) return "ours";
      const by = response.status === 409 ? text((await json(response))?.["held_by"]) : undefined;
      return by ? { by } : undefined;
    },
    "PUT",
  );
}

/** The profile that has it, `free`, or undefined when Library does not say. */
export function readLock(runtime: BrowserRuntime, saved: SavedDesign) {
  return ask(runtime, ["projects", fileOf(saved)], async (response): Promise<"free" | { by: string } | undefined> => {
    const answer = response.ok ? await json(response) : undefined;
    const { holder } = answer ?? {};
    if (holder === null) return "free";
    const by = typeof holder === "object" && holder && "held_by" in holder ? text(holder.held_by) : undefined;
    return by ? { by } : undefined;
  });
}

/** It must also reach Library while the page goes away or the person signs out, so nothing here can stop it. */
export function leaveLock(runtime: BrowserRuntime, saved: SavedDesign, session: string) {
  const base = runtime.apiBase("projects");
  const init = { method: "DELETE", keepalive: true, credentials: "same-origin" } as const;
  // If it does not arrive, the lock runs out by itself.
  if (base) void fetch(`${base}${fileOf(saved)}/${session}`, init).catch(() => undefined);
}

/** What the person is called. */
export function readName(runtime: BrowserRuntime, profile: string) {
  return ask(runtime, ["host", `people/${encodeURIComponent(profile)}/name`], async (response) =>
    response.ok ? text((await json(response))?.["name"]) : undefined,
  );
}

/** What was saved since. */
export interface Newer {
  readonly newer: SavedDesign | undefined;
}

interface History {
  readonly files: readonly { readonly id: string; readonly revisions: readonly Revision[] }[];
}
interface Revision {
  readonly id: string;
  readonly file_name: string;
}

/** The newest revision of the file when that is another one, or undefined when Library does not say. */
export function readNewer(runtime: BrowserRuntime, saved: SavedDesign) {
  const path = `library/${encodeURIComponent(saved.projectId)}/files`;
  return ask(runtime, ["projects", path], async (response): Promise<Newer | undefined> => {
    if (!response.ok) return undefined;
    const { files }: History = await response.json();
    const revisions = files.find(({ id }) => id === saved.fileId)?.revisions ?? [];
    const newest = revisions.at(-1);
    if (!newest || newest.id === saved.revisionId) return { newer: undefined };
    const { branchedFrom: _, ...same } = saved;
    return { newer: { ...same, revisionId: newest.id, revision: revisions.length, fileName: newest.file_name } };
  });
}
