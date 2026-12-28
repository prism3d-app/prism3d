import { tips } from "../../project-files/catalog";
import type { ProjectHistory } from "../../project-files/file-api";
import type { Project } from "../../screen/library";

/** The exact revision that was chosen, as `projects-file-chosen` gives it to the page. */
export interface SavedFile {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly revisionId: string;
  /** Counts from 1 in the order the file's revisions were saved, as its history does. */
  readonly revision: number;
  readonly fileName: string;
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
        revisionId: revision.id,
        revision: file.revisions.indexOf(revision) + 1,
        fileName: revision.file_name,
        savedAt: revision.saved_at,
      })),
    )
    .sort((one, other) => Date.parse(other.savedAt) - Date.parse(one.savedAt));
}
