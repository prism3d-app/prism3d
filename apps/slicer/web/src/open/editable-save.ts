import type { RevisionSelection } from "@prism3d/shared/library";
import type { EditorDocument } from "./editor-document";
import { type LibraryModel, sameLibraryAccess } from "./library";
import type { ModelRequests } from "./model-requests";
import type { PartSources } from "./part-sources";
import type { WriteResult } from "./write-editable";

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
): Promise<WriteResult> {
  const { document, current } = editor.capture();
  const referenced = sources.snapshot(document);
  const allowed = () =>
    (!model.library || sameLibraryAccess(model.library)) &&
    referenced.every(({ library }) => !library || sameLibraryAccess(library));
  const stopped = () => {
    if (cancel?.aborted) return "cancelled";
    if (model.signal.aborted || !current() || !allowed()) return "stale";
    return undefined;
  };
  const before = stopped();
  if (before) return { status: before };
  const revisions: [number, RevisionSelection][] = [];
  if (model.library) revisions.push([0, reference(model.library)]);
  for (const { id, library } of referenced) if (library) revisions.push([id, reference(library)]);
  const result = await requests.prepare({ type: "write-editable", document, revisions }, model.signal, cancel);
  const after = stopped();
  if (after) return { status: after };
  return result?.type === "write-editable" ? result.result : { status: "unavailable" };
}
