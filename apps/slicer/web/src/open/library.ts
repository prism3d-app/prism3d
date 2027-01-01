import { revisionOriginal, type SavedRevision } from "@prism3d/shared/library";
import type { BrowserRuntime, Resource, Session } from "@prism3d/shared/runtime";
import { readToolpathOriginal } from "../toolpath/response";
import { isTextToolpath } from "./kinds";

export type LibraryError = "library-access" | "library-unavailable";
export type LibraryRead = Blob | LibraryError | "too-large" | "toolpath-large";

export interface LibraryModel {
  readonly runtime: BrowserRuntime;
  readonly session: Session | null;
  readonly saved: SavedRevision;
  readonly readOnlyOnOpen?: true;
}

export function isLibrarySource(source: Blob | LibraryModel): source is LibraryModel {
  return "saved" in source;
}

export function watchLibraryAccess(model: LibraryModel, wait: AbortSignal, lost: () => void) {
  model.runtime.sessionSignal?.addEventListener("abort", lost, { signal: wait, once: true });
}

const owner = { id: "projects" };
let nextRead = 0;
// The Projects original service has this absolute file ceiling. Format-specific budgets are checked by the reader.
const maxOriginalBytes = 512 * 1024 * 1024;

export function sameLibraryAccess({ runtime, session }: LibraryModel) {
  return session !== null && runtime.session === session;
}

export function libraryDownload(model: LibraryModel) {
  const base = model.runtime.apiBase(owner.id);
  return base && sameLibraryAccess(model) ? base + revisionOriginal(model.saved) : undefined;
}

function refused(status: number): LibraryError {
  return status === 401 || status === 403 || status === 404 ? "library-access" : "library-unavailable";
}

function original(model: LibraryModel, signal: AbortSignal): Resource<LibraryRead> {
  const { saved } = model;
  return {
    owner,
    // A retry must not inherit a failed or aborted query that has not been collected yet.
    key: ["slicer-original", saved.projectId, saved.revisionId, ++nextRead],
    oneVisit: true,
    async read({ request }) {
      if (!sameLibraryAccess(model)) return "library-access";
      const response = await request(revisionOriginal(saved), { signal, redirect: "error" });
      if (!response.ok) return refused(response.status);
      const toolpath = isTextToolpath(saved.fileName);
      if (!toolpath && Number(response.headers.get("content-length")) > maxOriginalBytes) {
        void response.body?.cancel().catch(() => undefined);
        return "too-large";
      }
      const bytes = toolpath ? await readToolpathOriginal(response) : await response.blob();
      return sameLibraryAccess(model) ? bytes : "library-access";
    },
  };
}

/** A one-visit read. Closing the session cancels it, even before a worker exists. */
export async function readLibraryModel(model: LibraryModel, signal: AbortSignal) {
  if (!sameLibraryAccess(model) || signal.aborted) return "library-access";
  return new Promise<LibraryRead>((resolve) => {
    let done = false;
    const abort = () => end("library-access");
    function end(value: LibraryRead) {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", abort);
      // A cached or detached resource can answer before `watch` returns.
      queueMicrotask(() => watch.unsubscribe());
      resolve(value);
    }
    signal.addEventListener("abort", abort, { once: true });
    const watch = model.runtime.watch(original(model, signal), (value) => {
      if (!sameLibraryAccess(model)) return end("library-access");
      if (value.status === "ready") return end(value.data);
      if (value.status !== "loading") end("library-unavailable");
    });
  });
}
