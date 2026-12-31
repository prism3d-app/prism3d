import type { RevisionSelection } from "@prism3d/shared/library";
import type { EditorDocument } from "./editor-document";
import { type LibraryModel, sameLibraryAccess } from "./library";
import type { ModelRequests } from "./model-requests";
import type { PartSources } from "./part-sources";
import type { WriteDocument, WriteResult } from "./write-editable";

type Review = Extract<WriteResult, { status: "review" }>;
type Written = Extract<WriteResult, { status: "ready" | "converted" }>;
type Captured = { readonly current: () => boolean; readonly checkpoint: () => void };
export type EditableWriteResult = Exclude<WriteResult, Written> | (Written & Captured);
export type EditableWrite =
  | Exclude<EditableWriteResult, Review>
  | (Review & { readonly confirm?: (cancel?: AbortSignal) => Promise<EditableWriteResult> });

function reference({ saved: { projectId, fileId, revisionId } }: LibraryModel): RevisionSelection {
  return { projectId, fileId, revisionId };
}

function saveSignal(review?: AbortSignal, confirmation?: AbortSignal) {
  return review && confirmation ? AbortSignal.any([review, confirmation]) : (confirmation ?? review);
}

/** Capture the current document and authorizations once. Do not reread sources,
 * retain access grants in the archive, or deliver a stale result to a save flow. */
export async function saveEditable(
  model: { readonly library?: LibraryModel | undefined; readonly signal: AbortSignal },
  editor: EditorDocument,
  sources: PartSources,
  requests: ModelRequests,
  reviewSignal?: AbortSignal,
): Promise<EditableWrite> {
  const { document, current, checkpoint } = editor.capture();
  const referenced = sources.snapshot(document);
  const allowed = () =>
    (!model.library || sameLibraryAccess(model.library)) &&
    referenced.every(({ library }) => !library || sameLibraryAccess(library));
  const stopped = (cancel?: AbortSignal) => {
    if (reviewSignal?.aborted || cancel?.aborted) return "cancelled";
    if (model.signal.aborted || !current() || !allowed()) return "stale";
    return undefined;
  };
  const revisions: [number, RevisionSelection][] = [];
  if (model.library) revisions.push([0, reference(model.library)]);
  for (const { id, library } of referenced) if (library) revisions.push([id, reference(library)]);

  async function write(cancel?: AbortSignal, approved?: WriteDocument["approved"]): Promise<EditableWriteResult> {
    const before = stopped(cancel);
    if (before) return { status: before };
    const result = await requests.prepare(
      { type: "write-editable", document, revisions, ...(approved && { approved }) },
      model.signal,
      saveSignal(reviewSignal, cancel),
    );
    const after = stopped(cancel);
    if (after) return { status: after };
    if (result?.type !== "write-editable") return { status: "unavailable" };
    const written = result.result;
    return written.status === "ready" || written.status === "converted"
      ? { ...written, current: () => stopped(cancel) === undefined, checkpoint }
      : written;
  }
  const result = await write();
  if (result.status !== "review" || !result.canSave) return result;
  // Bind confirmation to the exact reviewed document, access, and loss report.
  return { ...result, confirm: (cancel) => write(cancel, result.losses) };
}
