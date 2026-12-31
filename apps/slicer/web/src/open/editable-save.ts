import type { RevisionSelection } from "@prism3d/shared/library";
import type { EditorDocument } from "./editor-document";
import { type LibraryModel, sameLibraryAccess } from "./library";
import type { ModelRequests } from "./model-requests";
import type { PartSources } from "./part-sources";
import type { WriteDocument, WriteResult } from "./write-editable";

type Review = Extract<WriteResult, { status: "review" }>;
type EditableWrite =
  Exclude<WriteResult, Review> | (Review & { readonly confirm?: (cancel?: AbortSignal) => Promise<WriteResult> });

function reference({ saved: { projectId, fileId, revisionId } }: LibraryModel): RevisionSelection {
  return { projectId, fileId, revisionId };
}

/** Capture the current document and authorizations once. Do not reread sources,
 * retain access grants in the archive, or deliver a stale result to a save flow. */
export async function saveEditable(
  model: { readonly library?: LibraryModel | undefined; readonly signal: AbortSignal },
  editor: EditorDocument,
  sources: PartSources,
  requests: ModelRequests,
  cancel?: AbortSignal,
): Promise<EditableWrite> {
  const { document, current } = editor.capture();
  const referenced = sources.snapshot(document);
  const allowed = () =>
    (!model.library || sameLibraryAccess(model.library)) &&
    referenced.every(({ library }) => !library || sameLibraryAccess(library));
  const stopped = (cancel?: AbortSignal) => {
    if (cancel?.aborted) return "cancelled";
    if (model.signal.aborted || !current() || !allowed()) return "stale";
    return undefined;
  };
  const revisions: [number, RevisionSelection][] = [];
  if (model.library) revisions.push([0, reference(model.library)]);
  for (const { id, library } of referenced) if (library) revisions.push([id, reference(library)]);

  async function write(cancel?: AbortSignal, approved?: WriteDocument["approved"]): Promise<WriteResult> {
    const before = stopped(cancel);
    if (before) return { status: before };
    const result = await requests.prepare(
      { type: "write-editable", document, revisions, ...(approved && { approved }) },
      model.signal,
      cancel,
    );
    const after = stopped(cancel);
    if (after) return { status: after };
    return result?.type === "write-editable" ? result.result : { status: "unavailable" };
  }
  const result = await write(cancel);
  if (result.status !== "review" || !result.canSave) return result;
  // Bind confirmation to the exact reviewed document, access, and loss report.
  return { ...result, confirm: (cancel) => write(cancel, result.losses) };
}
