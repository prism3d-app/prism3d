import type { Mutation, RequestContext } from "@prism3d/shared/runtime";
import { tips } from "../project-files/catalog";
import {
  type FileRevision,
  filesResource,
  nonempty,
  object,
  type ProjectFile,
  type ProjectHistory,
  refreshFilesKeys,
} from "../project-files/file-api";
import { placeInHistory, type SavedFile, savedRevision } from "../project-files/saved-file";
import { errorMessage, LibraryReadError, projectApi, projectResource } from "../screen/library";
import { projectsOwner } from "../screen/owner";
import { upload } from "../screen/upload";

/** Where a file went: the revision it follows, or the model of a new file. Sent again unchanged, it saves nothing twice. */
export interface Target {
  readonly parent: string | undefined;
  readonly model: string | undefined;
}

/** A file that another one was exported to, and the revision it was made from. */
export interface NewExport {
  /** The ID under which Library saves it no more than once. */
  readonly id: string;
  readonly file: File;
  readonly from: SavedFile;
  /** The program that made it, and how. */
  readonly tool: string;
  readonly settings: string | undefined;
  /** Where the same file was sent before, when the answer never came. */
  readonly earlier: Target | undefined;
}

export type ExportOutcome =
  | { readonly status: "saved"; readonly saved: SavedFile }
  /** Without a message, Library could not be reached. With `sent`, it may have been saved there. */
  | { readonly status: "failed"; readonly message?: string | undefined; readonly sent?: Target | undefined };

const gone = "This project is no longer in Library, or you can’t change it.";

const fileWith = ({ files }: ProjectHistory, revision: string) =>
  files.find(({ revisions }) => revisions.some(({ id }) => id === revision));

/** The file of that name carries on where it was saved last. A new one sits with what it was made from. */
function target({ files }: ProjectHistory, made: ProjectFile, name: string): Target {
  const wanted = name.toLowerCase();
  const before = files.find((file) => file !== made && file.file_name.toLowerCase() === wanted);
  const [last] = before ? tips(before).sort((one, other) => Date.parse(other.saved_at) - Date.parse(one.saved_at)) : [];
  return { parent: last?.id, model: before ? undefined : (made.model_id ?? undefined) };
}

function form({ id, file, from, tool, settings }: NewExport, { parent, model }: Target) {
  const body = new FormData();
  body.set("save_id", id);
  body.set("file", file);
  if (parent) body.set("parent_revision_id", parent);
  else if (model) body.set("model_id", model);
  body.set("derivation", JSON.stringify({ revision_ids: [from.revisionId], tool, settings: settings ?? null }));
  return body;
}

/** What is known of the new revision before the history is read again. */
interface Answer {
  readonly id: string;
  readonly fileId: string;
  /** The revisions that its file had. */
  readonly before: readonly Pick<FileRevision, "id" | "parent_revision_id">[];
  readonly parent: string | undefined;
}

/** Library gives no number. When the history cannot be read again, it is the next one of its file. */
async function place(context: RequestContext, { from, file }: NewExport, { id, fileId, before, parent }: Answer) {
  const history = await filesResource(from.projectId)
    .read(context)
    .catch(() => undefined);
  const saved = history && fileWith(history, id);
  const revision = saved?.revisions.find((one) => one.id === id);
  if (saved && revision) return savedRevision({ id: from.projectId, title: from.projectTitle }, saved, revision);
  const { projectId, projectTitle } = from;
  const next = { id, parent_revision_id: parent ?? null };
  const number = placeInHistory([...before, next], next);
  return { projectId, projectTitle, fileId, revisionId: id, fileName: file.name, ...number };
}

/** The IDs Library gave, why it refused, or undefined when nobody knows whether it was saved. */
async function send(context: RequestContext, wanted: NewExport, to: Target) {
  const path = `${projectApi(wanted.from.projectId)}/files`;
  const response = await upload(context, path, form(wanted, to), "").catch(() => null);
  const reply: unknown = await response?.json().catch(() => null);
  if (!response || response.status >= 500) return undefined;
  const values = object(reply) ? reply : {};
  if (!response.ok) return { refused: errorMessage(values["error"], gone) };
  const { revision_id: id, file_id: fileId } = values;
  return nonempty(id) && nonempty(fileId) ? { id, fileId } : undefined;
}

/** `sending` is told where the file goes before it does, for when the answer is thrown away. */
async function save(context: RequestContext, wanted: NewExport, sending: (to: Target) => void): Promise<ExportOutcome> {
  const { from, earlier } = wanted;
  const history = await filesResource(from.projectId).read(context);
  const made = fileWith(history, from.revisionId);
  if (!made) return { status: "failed", message: gone };
  const to = earlier ?? target(history, made, wanted.file.name);
  sending(to);
  const answer = await send(context, wanted, to);
  if (!answer) return { status: "failed", sent: to };
  if (answer.id === undefined) return { status: "failed", message: answer.refused };
  const before = (to.parent && fileWith(history, to.parent)?.revisions) || [];
  return { status: "saved", saved: await place(context, wanted, { ...answer, before, parent: to.parent }) };
}

/** The runtime remembers what a write was given. The file is taken out of it when the write is over. */
export interface SaveExport {
  readonly project: string;
  save: NewExport | undefined;
  /** Where the file was sent, once it was. It is still known when the write's answer is thrown away. */
  sent: Target | undefined;
}

export const saveExport: Mutation<SaveExport, ExportOutcome> = {
  owner: projectsOwner,
  record: ({ project }) => projectResource(project).key,
  async write(input, context) {
    const { save: wanted } = input;
    if (!wanted) throw new TypeError("There is no file to save");
    try {
      return await save(context, wanted, (to) => {
        input.sent = to;
      });
    } catch (error) {
      // Nothing was sent, so what is known of an earlier try is still the same.
      const isGone = error instanceof LibraryReadError && (error.status === 403 || error.status === 404);
      return { status: "failed", message: isGone ? gone : undefined, sent: wanted.earlier };
    } finally {
      input.save = undefined;
    }
  },
  effects(outcome, { project }, cache) {
    if (outcome.status === "saved") cache.invalidate(...refreshFilesKeys(project));
  },
};
