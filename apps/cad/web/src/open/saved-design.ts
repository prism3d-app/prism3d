import type { BrowserRuntime, Resource } from "@prism3d/shared/runtime";
import type { Refused, Shown } from "./worker-side";

/** One exact revision in Library, as the chooser from Projects gives it. */
export interface SavedDesign {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly fileId: string;
  readonly revisionId: string;
  readonly revision: number;
  readonly fileName: string;
  /** The number of the revision it was made from, when that one already had a newer revision. */
  readonly branchedFrom?: number;
}

/** What the design is called, which is its file without the ending. */
export const nameOf = (fileName: string) => fileName.replace(/(?<=.)\.cad$/i, "");

export function bodyCount({ view }: Shown) {
  const count = view?.bodies.length ?? 0;
  return `${count} ${count === 1 ? "body" : "bodies"}`;
}

/** Why Library did not give the file. */
type NotRead = "missing" | "unavailable";

/** The file that is opening, or that could not be opened when there is a reason. */
export interface FileStatus {
  readonly name: string;
  /** Set for a file from Library. */
  readonly saved?: SavedDesign;
  /** Set for an unsaved design in this browser. */
  readonly isDraft?: boolean;
  readonly reason?: Refused | NotRead | "discarded";
}

const projects = { id: "projects" };

const originalPath = ({ projectId, revisionId }: SavedDesign) =>
  `library/${encodeURIComponent(projectId)}/revisions/${encodeURIComponent(revisionId)}/original`;

/** Where the browser can download the same bytes. Undefined when Projects is not installed. */
export function downloadHref(runtime: BrowserRuntime, saved: SavedDesign) {
  const base = runtime.apiBase(projects.id);
  return base && base + originalPath(saved);
}

export function profileOf({ session }: BrowserRuntime) {
  return session?.access.profile;
}

/** A local design has no Library query to notify the page when access ends. */
export const currentProfile: Resource<string> = {
  owner: { id: "cad" },
  key: ["profile"],
  read: async ({ session }) => session.access.profile,
};

/** Only the same verified session may publish the result of opening a design. */
export function whileSameAccess(runtime: BrowserRuntime) {
  const before = JSON.stringify(runtime.session);
  return () => runtime.session !== null && JSON.stringify(runtime.session) === before;
}

class NotGiven extends Error {
  constructor(readonly reason: NotRead) {
    super(`Library did not give the design: ${reason}`);
  }
}

function original(saved: SavedDesign, isAllowed: () => boolean): Resource<Blob> {
  return {
    owner: projects,
    key: ["cad-original", saved.projectId, saved.revisionId],
    oneVisit: true,
    async read({ request }) {
      if (!isAllowed()) throw new NotGiven("missing");
      const response = await request(originalPath(saved));
      if (response.ok) return response.blob();
      throw new NotGiven(response.status === 403 || response.status === 404 ? "missing" : "unavailable");
    },
  };
}

/** The bytes of that revision, or why there are none. A read that loses access for a moment starts again after it. */
export function readSaved(runtime: BrowserRuntime, saved: SavedDesign) {
  return new Promise<Blob | NotRead>((resolve) => {
    if (!runtime.session) return resolve("unavailable");
    const reading = runtime.watch(original(saved, whileSameAccess(runtime)), (value) => {
      if (value.status === "loading" || value.status === "signed-out") return;
      // It can answer before `watch` returns.
      queueMicrotask(() => reading.unsubscribe());
      if (value.status === "ready") return resolve(value.data);
      const error = value.status === "failed" ? value.error : undefined;
      resolve(error instanceof NotGiven ? error.reason : "unavailable");
    });
  });
}
