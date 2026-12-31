import { isRecord } from "@prism3d/shared/cad/shape";
import type { RevisionSelection } from "@prism3d/shared/library";
import type { BrowserRuntime, Mutation, Resource } from "@prism3d/shared/runtime";
import { newId } from "../server/wire";

type Request = { readonly file: RevisionSelection; readonly id: string; readonly method: "PUT" | "DELETE" };
type Outcome = "held" | "locked" | "unavailable";
type Preview = "preview" | "locked" | "unavailable";
let nextLockRead = 0;

/** Recovery only reads the existing lease. A later Start editing action may acquire it. */
export function inspectSaveLease(runtime: BrowserRuntime, file: RevisionSelection, signal: AbortSignal) {
  const resource: Resource<Preview> = {
    owner: { id: "projects" },
    key: ["slicer-file-lock-preview", ++nextLockRead],
    oneVisit: true,
    async read({ request }) {
      const response = await request(lockPath(file, ""), { signal, redirect: "error" });
      if (!response.ok) return "unavailable";
      const reply: unknown = await response.json();
      if (!isRecord(reply)) return "unavailable";
      return reply["holder"] === null ? "preview" : isRecord(reply["holder"]) ? "locked" : "unavailable";
    },
  };
  if (signal.aborted) return Promise.resolve<Preview>("unavailable");
  return new Promise<Preview>((resolve) => {
    const finish = (state: Preview) => {
      signal.removeEventListener("abort", abort);
      queueMicrotask(() => read.unsubscribe());
      resolve(state);
    };
    const abort = () => finish("unavailable");
    signal.addEventListener("abort", abort, { once: true });
    const read = runtime.watch(resource, (value) => {
      if (value.status === "ready") finish(value.data);
      else if (value.status !== "loading") abort();
    });
  });
}

function lockPath({ projectId, fileId }: RevisionSelection, id: string) {
  const path = `library/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/lock`;
  return id ? `${path}/${encodeURIComponent(id)}` : path;
}

const editLock: Mutation<Request, Outcome> = {
  owner: { id: "projects" },
  transient: true,
  record: ({ file }) => ["slicer-file-lock", file.projectId, file.fileId],
  async write({ file, id, method }, { request }) {
    const response = await request(lockPath(file, id), {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 409) return "locked";
    return response.ok ? "held" : "unavailable";
  },
};

/** Projects grants and rechecks the same file lease used by its revision writer. */
export async function takeSaveLease(runtime: BrowserRuntime, file: RevisionSelection, untilClosed: AbortSignal) {
  if (!runtime.session || untilClosed.aborted) return { status: "unavailable" } as const;
  const session = runtime.session;
  const id = newId();
  const status = await runtime.mutate(editLock, { file, id, method: "PUT" }).catch(() => "unavailable" as const);
  if (status !== "held") return { status };
  let held = true;
  const release = (pageExit = false) => {
    if (!held) return;
    held = false;
    untilClosed.removeEventListener("abort", closed);
    if (session === runtime.session) {
      // A failed release is bounded by the service's lease expiry.
      if (pageExit) {
        const base = runtime.apiBase("projects");
        if (base)
          void fetch(base + lockPath(file, id), {
            method: "DELETE",
            keepalive: true,
            credentials: "same-origin",
          }).catch(() => undefined);
      } else void runtime.mutate(editLock, { file, id, method: "DELETE" }).catch(() => undefined);
    }
  };
  const closed = () => release();
  if (untilClosed.aborted || session !== runtime.session) {
    release();
    return { status: "unavailable" } as const;
  }
  untilClosed.addEventListener("abort", closed, { once: true });
  const renew = () =>
    session !== runtime.session || untilClosed.aborted
      ? Promise.resolve("unavailable" as const)
      : runtime.mutate(editLock, { file, id, method: "PUT" }).catch(() => "unavailable" as const);
  return { status, id, release, renew } as const;
}
