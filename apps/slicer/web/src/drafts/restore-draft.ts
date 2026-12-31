import { isList, isRecord } from "@prism3d/shared/cad/shape";
import { type SavedRevision, sameRevision, slicerModelExtensions } from "@prism3d/shared/library";
import type { Resource } from "@prism3d/shared/runtime";
import { fileExtension } from "../open/kinds";
import { type LibraryModel, readLibraryModel } from "../open/library";
import type { IntakeSource } from "../open/part-sources";
import {
  availableDraft,
  type Draft,
  type DraftAccess,
  type DraftSource,
  draftSnapshot,
  MAX_DRAFT_BYTES,
} from "./draft";

const owner = { id: "projects" };
let nextRead = 0;
type History = { readonly exact: SavedRevision; readonly latest: boolean };

function matchingRevision(files: unknown, saved: SavedRevision): History | undefined {
  if (!isList(files)) return;
  const file = files.find((entry) => isRecord(entry) && entry["id"] === saved.fileId);
  if (!isRecord(file) || !isList(file["revisions"])) return;
  const revisions = file["revisions"];
  const index = revisions.findIndex((entry) => isRecord(entry) && entry["id"] === saved.revisionId);
  const row = revisions[index];
  if (!isRecord(row)) return;
  const fileName = row["file_name"];
  if (typeof fileName !== "string" || !slicerModelExtensions.some((ext) => ext === fileExtension(fileName))) return;
  return { exact: { ...saved, fileName, revision: index + 1 }, latest: index === revisions.length - 1 };
}

/** Resolve the file/revision pair through Projects with a fresh authenticated GET, not the browser's old catalog. */
export async function draftRevision(access: DraftAccess, saved: SavedRevision, cancel: AbortSignal) {
  const signal = AbortSignal.any([cancel, access.signal]);
  if (signal.aborted) return;
  const resource: Resource<History | null> = {
    owner,
    key: ["slicer-draft-revision", ++nextRead],
    oneVisit: true,
    async read({ request }) {
      const response = await request(`library/${encodeURIComponent(saved.projectId)}/files`, {
        signal,
        redirect: "error",
      });
      if (!response.ok) return null;
      const reply: unknown = await response.json();
      return (isRecord(reply) && matchingRevision(reply["files"], saved)) || null;
    },
  };
  return new Promise<History | undefined>((resolve) => {
    const finish = (value?: History) => {
      signal.removeEventListener("abort", abort);
      queueMicrotask(() => read.unsubscribe());
      resolve(value);
    };
    const abort = () => finish();
    signal.addEventListener("abort", abort, { once: true });
    const read = access.runtime.watch(resource, (value) => {
      if (signal.aborted) finish();
      else if (value.status === "ready") finish(value.data ?? undefined);
      else if (value.status !== "loading") finish();
    });
  });
}

async function load(access: DraftAccess, source: DraftSource, cancel: AbortSignal, exact?: SavedRevision) {
  if (cancel.aborted) return;
  if (source instanceof Blob) return { file: source };
  const saved = exact && sameRevision(source, exact) ? exact : (await draftRevision(access, source, cancel))?.exact;
  const { runtime } = access;
  if (!saved || !access.current() || cancel.aborted) return;
  const library: LibraryModel = { runtime, session: runtime.session, saved };
  const file = await readLibraryModel(library, cancel);
  return typeof file === "string" ? undefined : { file, library };
}

async function parts(access: DraftAccess, draft: Draft, cancel: AbortSignal, remaining: number) {
  const sources: IntakeSource[] = [];
  for (const part of draft.payload.sources) {
    const loaded = await load(access, part.source, cancel);
    if (!loaded || loaded.file.size > remaining) return;
    remaining -= loaded.file.size;
    sources.push({ id: part.id, name: loaded.library?.saved.fileName ?? part.name, ...loaded });
  }
  return sources;
}

/** Device data is local, while every Library source is fetched anew after resolving the exact identity. */
export async function restoreDraft(access: DraftAccess, draft: Draft, cancel: AbortSignal, now = Date.now) {
  if (!availableDraft(access, draft.info, now()) || cancel.aborted) return { status: "unavailable" } as const;
  const { base } = draft.info;
  const head = base && (await draftRevision(access, base, cancel));
  if (base && !head) return { status: "unavailable" } as const;
  if (head && !head.latest) return { status: "base-changed" } as const;
  const opened = await load(access, draft.payload.source, cancel, head?.exact);
  if (!opened || opened.file.size > MAX_DRAFT_BYTES) return { status: "unavailable" } as const;
  const sources = await parts(access, draft, cancel, MAX_DRAFT_BYTES - opened.file.size);
  if (!sources || cancel.aborted) return { status: "unavailable" } as const;
  const source = opened.library ?? new File([opened.file], draft.info.name, { type: opened.file.type });
  const { runtime } = access;
  const current = head && { saved: head.exact, runtime, session: runtime.session };
  const token = draftSnapshot(access, draft, source, opened.file, sources, now(), current);
  return token ? ({ status: "ready", token, current: current?.saved } as const) : ({ status: "unavailable" } as const);
}
