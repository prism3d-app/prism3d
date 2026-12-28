import type { ChooseFiles, SavedRevision } from "@prism3d/shared/library";
import type { Project } from "../screen/library";
import { tips } from "./catalog";
import type { FileRevision, ProjectHistory } from "./file-api";

export type SavedFile = SavedRevision;

type Ancestry = Pick<FileRevision, "id" | "parent_revision_id">;

/** Which of the revisions of its file it is. */
export function placeInHistory(revisions: readonly Ancestry[], revision: Ancestry) {
  const index = revisions.indexOf(revision);
  const { parent_revision_id: parent } = revision;
  const isBranch = parent !== null && revisions.slice(0, index).some((other) => other.parent_revision_id === parent);
  const branchedFrom = isBranch ? revisions.findIndex(({ id }) => id === parent) + 1 : 0;
  return { revision: index + 1, ...(branchedFrom && { branchedFrom }) };
}

/** Newest first. Callers may offer all revisions, or only each branch tip. */
export function choiceRevisions(
  { id, title }: Pick<Project, "id" | "title">,
  history: ProjectHistory,
  { extensions, history: all }: ChooseFiles,
): (SavedRevision & { readonly savedAt: string })[] {
  const endings = extensions.map((extension) => `.${extension.toLowerCase()}`);
  return history.files
    .filter(({ file_name }) => endings.some((ending) => file_name.toLowerCase().endsWith(ending)))
    .flatMap((file) =>
      (all ? file.revisions : tips(file)).map((revision) => ({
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
