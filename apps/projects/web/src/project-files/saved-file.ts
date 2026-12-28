import type { Project } from "../screen/library";
import { tips } from "./catalog";
import type { FileRevision, ProjectHistory } from "./file-api";

/** The exact revision that was chosen, as `projects-file-chosen` gives it to the page. */
export interface SavedFile {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly fileId: string;
  readonly revisionId: string;
  /** Counts from 1 in the order the file's revisions were saved, as its history does. */
  readonly revision: number;
  readonly fileName: string;
  /** The number of the revision it was made from, when that one already had a newer revision. */
  readonly branchedFrom?: number;
}

type Ancestry = Pick<FileRevision, "id" | "parent_revision_id">;

/** Which of the revisions of its file it is. */
export function placeInHistory(revisions: readonly Ancestry[], revision: Ancestry) {
  const index = revisions.indexOf(revision);
  const { parent_revision_id: parent } = revision;
  const isBranch = parent !== null && revisions.slice(0, index).some((other) => other.parent_revision_id === parent);
  const branchedFrom = isBranch ? revisions.findIndex(({ id }) => id === parent) + 1 : 0;
  return { revision: index + 1, ...(branchedFrom && { branchedFrom }) };
}

/** Each file of that type, newest first. A file with branches is there once for the newest revision of each. */
export function newestRevisions(
  { id, title }: Pick<Project, "id" | "title">,
  history: ProjectHistory,
  extension: string,
) {
  const ending = `.${extension.toLowerCase()}`;
  return history.files
    .filter(({ file_name }) => file_name.toLowerCase().endsWith(ending))
    .flatMap((file) =>
      tips(file).map((revision) => ({
        projectId: id,
        projectTitle: title,
        fileId: file.id,
        revisionId: revision.id,
        ...placeInHistory(file.revisions, revision),
        fileName: revision.file_name,
        savedAt: revision.saved_at,
      })),
    )
    .sort((one, other) => Date.parse(other.savedAt) - Date.parse(one.savedAt));
}
