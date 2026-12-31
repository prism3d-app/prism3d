import type { RevisionSelection } from "@prism3d/shared/library";
import type { BrowserRuntime, Mutation } from "@prism3d/shared/runtime";
import { newId } from "../server/wire";

type Request = { readonly file: RevisionSelection; readonly id: string; readonly method: "PUT" | "DELETE" };
type Outcome = "held" | "locked" | "unavailable";

function lockPath({ projectId, fileId }: RevisionSelection, id: string) {
  return `library/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/lock/${encodeURIComponent(id)}`;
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
  const release = () => {
    if (!held) return;
    held = false;
    untilClosed.removeEventListener("abort", release);
    if (session === runtime.session) {
      // A failed release is bounded by the service's lease expiry.
      void runtime.mutate(editLock, { file, id, method: "DELETE" }).catch(() => undefined);
    }
  };
  if (untilClosed.aborted || session !== runtime.session) {
    release();
    return { status: "unavailable" } as const;
  }
  untilClosed.addEventListener("abort", release, { once: true });
  return { status, id, release } as const;
}
