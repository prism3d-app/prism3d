import type { Mutation, RequestContext } from "@prism3d/shared/runtime";
import {
  filesResource,
  nonempty,
  object,
  type ProjectFile,
  type ProjectHistory,
  refreshFilesKeys,
} from "../project-files/file-api";
import { placeInHistory, type SavedFile } from "../project-files/saved-file";
import { errorMessage, LibraryReadError, projectApi, projectResource } from "../screen/library";
import { projectsOwner } from "../screen/owner";
import { upload } from "../screen/upload";

/** A file and the ID under which Library saves it no more than once. */
export interface Try {
  readonly id: string;
  readonly file: File;
}

/** A changed file, and the revision that it was made from. */
export interface NewRevision {
  readonly from: SavedFile;
  readonly next: Try;
  /** An earlier try whose answer never came, so it may have been saved. */
  readonly earlier: Try | undefined;
  /** The session that holds the file while it is edited. */
  readonly lockSession: string | undefined;
  /** The person knows that `from` has a newer revision. */
  readonly mayBranch: boolean;
}

export type RevisionOutcome =
  /** `file` is the one that is there now, which can be the earlier one. */
  | { readonly status: "saved"; readonly saved: SavedFile; readonly file: File }
  /** Nothing was sent: this would start a branch. */
  | { readonly status: "newer" }
  /** Without a message, Library could not be reached. `unanswered` may have been saved. */
  | { readonly status: "failed"; readonly message?: string | undefined; readonly unanswered?: Try | undefined };

const gone = "This file is no longer in Library, or you can’t change it.";

/** Undefined when Library could not be reached. */
function reason(error: unknown) {
  return error instanceof LibraryReadError && (error.status === 403 || error.status === 404) ? gone : undefined;
}

const read = (context: RequestContext, project: string) => filesResource(project).read(context);

const fileWith = ({ files }: ProjectHistory, revision: string) =>
  files.find(({ revisions }) => revisions.some(({ id }) => id === revision));

function form({ id, file }: Try, parent: string, lockSession: string | undefined) {
  const body = new FormData();
  body.set("save_id", id);
  body.set("parent_revision_id", parent);
  if (lockSession) body.set("lock_session_id", lockSession);
  body.set("file", file);
  return body;
}

/** The ID of the new revision, why there is none, or undefined when nobody knows. */
async function send(context: RequestContext, sent: Try, { from, lockSession }: NewRevision) {
  const { projectId, revisionId } = from;
  const path = `${projectApi(projectId)}/files`;
  const response = await upload(context, path, form(sent, revisionId, lockSession), "").catch(() => null);
  const reply: unknown = await response?.json().catch(() => null);
  if (!response || response.status >= 500) return undefined;
  const values = object(reply) ? reply : {};
  if (!response.ok) return { refused: errorMessage(values["error"], gone) };
  const id = values["revision_id"];
  return nonempty(id) ? { id } : undefined;
}

/** The answer has no number. When the history cannot be read again, it is the next one. */
async function place(context: RequestContext, before: ProjectFile, { from, id }: { from: SavedFile; id: string }) {
  const history = await read(context, from.projectId).catch(() => undefined);
  const file = history && fileWith(history, id);
  const revision = file?.revisions.find((one) => one.id === id);
  if (file && revision) return placeInHistory(file.revisions, revision);
  const next = { id, parent_revision_id: from.revisionId };
  return placeInHistory([...before.revisions, next], next);
}

async function transfer(context: RequestContext, sent: Try, wanted: NewRevision, before: ProjectFile) {
  const { from } = wanted;
  const answer = await send(context, sent, wanted);
  if (!answer) return { status: "failed", unanswered: sent } as const;
  if (answer.id === undefined) return { status: "failed", message: answer.refused } as const;
  const { projectId, projectTitle } = from;
  const number = await place(context, before, { from, id: answer.id });
  const saved = {
    projectId,
    projectTitle,
    fileId: before.id,
    revisionId: answer.id,
    fileName: sent.file.name,
    ...number,
  };
  return { status: "saved", saved, file: sent.file } as const;
}

async function save(context: RequestContext, wanted: NewRevision): Promise<RevisionOutcome> {
  const { from, next, earlier, mayBranch } = wanted;
  const file = fileWith(await read(context, from.projectId), from.revisionId);
  if (!file) return { status: "failed", message: gone };
  const newer = file.revisions.filter((revision) => revision.parent_revision_id === from.revisionId);
  // Sending the same bytes under the same ID again asks whether that one is the earlier try, and saves nothing.
  if (earlier && newer.some(({ size }) => size === earlier.file.size)) return transfer(context, earlier, wanted, file);
  if (newer.length && !mayBranch) return { status: "newer" };
  return transfer(context, next, wanted, file);
}

/** The runtime remembers what a write was given. The file is taken out of it when the write is over. */
export interface SaveRevision {
  readonly project: string;
  save: NewRevision | undefined;
}

export const saveRevision: Mutation<SaveRevision, RevisionOutcome> = {
  owner: projectsOwner,
  record: ({ project }) => projectResource(project).key,
  async write(input, context) {
    const { save: wanted } = input;
    if (!wanted) throw new TypeError("There is no file to save");
    try {
      return await save(context, wanted);
    } catch (error) {
      // Nothing was sent, so what is known of an earlier try is still the same.
      return { status: "failed", message: reason(error), unanswered: wanted.earlier };
    } finally {
      input.save = undefined;
    }
  },
  effects(outcome, { project }, cache) {
    if (outcome.status === "saved") cache.invalidate(...refreshFilesKeys(project));
  },
};
