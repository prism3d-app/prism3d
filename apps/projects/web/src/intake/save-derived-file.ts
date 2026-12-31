import type { SavedRevision } from "@prism3d/shared/library";
import type { RequestContext } from "@prism3d/shared/runtime";
import { filesResource, nonempty, object } from "../project-files/file-api";
import { errorMessage, LibraryReadError, projectApi } from "../screen/library";
import { upload } from "../screen/upload";
import type { NewFile, SaveOutcome } from "./save-new-file";

/** The normal Library upload accepts lineage and the output in the same transaction. */
export async function saveDerived(context: RequestContext, save: NewFile, from: SavedRevision): Promise<SaveOutcome> {
  if (!("project" in save.destination) || save.destination.project !== from.projectId)
    return { status: "failed", isUnconfirmed: false, message: "Save this copy in its source project." };
  const history = await filesResource(from.projectId).read(context);
  const source = history.files.find(({ id }) => id === from.fileId);
  if (!source?.revisions.some(({ id }) => id === from.revisionId)) throw new LibraryReadError(404);
  const body = new FormData();
  body.set("file", save.file);
  body.set("save_id", save.id);
  if (source.model_id) body.set("model_id", source.model_id);
  body.set("derivation", JSON.stringify({ revision_ids: [from.revisionId], tool: "Prism3D Slicer", settings: null }));
  const response = await upload(context, `${projectApi(from.projectId)}/files`, body, "").catch(() => undefined);
  const reply: unknown = await response?.json().catch(() => undefined);
  if (!response || response.status >= 500) return { status: "failed", isUnconfirmed: true };
  if (!response.ok) {
    const message = errorMessage(object(reply) ? reply["error"] : undefined, "Could not save this 3MF copy.");
    return { status: "failed", isUnconfirmed: save.isUnconfirmed, message };
  }
  const { file_id: fileId, revision_id: revision } = object(reply) ? reply : {};
  if (!nonempty(fileId) || !nonempty(revision) || fileId === from.fileId || revision === from.revisionId)
    return { status: "failed", isUnconfirmed: true };
  return { status: "saved", project: from.projectId, fileId, revision, isEarlier: save.isUnconfirmed };
}
