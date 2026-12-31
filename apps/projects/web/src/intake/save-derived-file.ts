import type { SavedRevision } from "@prism3d/shared/library";
import type { RequestContext } from "@prism3d/shared/runtime";
import { filesResource, nonempty, object } from "../project-files/file-api";
import { errorMessage, LibraryReadError, projectApi } from "../screen/library";
import { upload } from "../screen/upload";
import type { NewFile, SaveOutcome } from "./save-new-file";

function uploadForm(save: NewFile, from: SavedRevision, model: string | null) {
  const body = new FormData();
  body.set("file", save.file);
  body.set("save_id", save.id);
  if (model) body.set("model_id", model);
  body.set("derivation", JSON.stringify({ revision_ids: [from.revisionId], tool: "Prism3D Slicer", settings: null }));
  return body;
}

function result(value: unknown, from: SavedRevision, isEarlier: boolean): SaveOutcome {
  const { file_id: fileId, revision_id: revision } = object(value) ? value : {};
  if (nonempty(fileId) && nonempty(revision) && fileId !== from.fileId && revision !== from.revisionId)
    return { status: "saved", project: from.projectId, fileId, revision, isEarlier };
  return { status: "failed", isUnconfirmed: true };
}

async function outcome(
  response: Response | undefined,
  from: SavedRevision,
  isUnconfirmed: boolean,
): Promise<SaveOutcome> {
  if (!response || response.status >= 500) return { status: "failed", isUnconfirmed: true };
  const reply: unknown = await response.json().catch(() => undefined);
  if (response.ok) return result(reply, from, isUnconfirmed);
  const message = errorMessage(object(reply) ? reply["error"] : undefined, "Could not save this 3MF copy.");
  return { status: "failed", isUnconfirmed, message };
}

/** The normal Library upload accepts lineage and the output in the same transaction. */
export async function saveDerived(context: RequestContext, save: NewFile, from: SavedRevision): Promise<SaveOutcome> {
  if (!("project" in save.destination) || save.destination.project !== from.projectId)
    return { status: "failed", isUnconfirmed: false, message: "Save this copy in its source project." };
  const history = await filesResource(from.projectId).read(context);
  const source = history.files.find(({ id }) => id === from.fileId);
  if (!source?.revisions.some(({ id }) => id === from.revisionId)) throw new LibraryReadError(404);
  const form = uploadForm(save, from, source.model_id);
  const response = await upload(context, `${projectApi(from.projectId)}/files`, form, "").catch(() => undefined);
  return outcome(response, from, save.isUnconfirmed);
}
