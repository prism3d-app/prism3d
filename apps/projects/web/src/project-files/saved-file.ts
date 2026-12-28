import { type ChooseFiles, fileExtension, type SavedRevision } from "@prism3d/shared/library";
import type { Project } from "../screen/library";
import { tips } from "./catalog";
import type { FileRevision, ProjectFile, ProjectHistory } from "./file-api";

export type SavedFile = SavedRevision;

type Ancestry = Pick<FileRevision, "id" | "parent_revision_id">;
type SavedProject = Pick<Project, "id" | "title">;

/** Which of the revisions of its file it is. */
export function placeInHistory(revisions: readonly Ancestry[], revision: Ancestry) {
  const index = revisions.indexOf(revision);
  const { parent_revision_id: parent } = revision;
  const isBranch = parent !== null && revisions.slice(0, index).some((other) => other.parent_revision_id === parent);
  const branchedFrom = isBranch ? revisions.findIndex(({ id }) => id === parent) + 1 : 0;
  return { revision: index + 1, ...(branchedFrom && { branchedFrom }) };
}

export function savedRevision(project: SavedProject, file: ProjectFile, revision: FileRevision): SavedRevision {
  return {
    projectId: project.id,
    projectTitle: project.title,
    fileId: file.id,
    revisionId: revision.id,
    ...placeInHistory(file.revisions, revision),
    fileName: revision.file_name,
  };
}

export function matchesChoice({ file_name }: FileRevision, { extensions }: ChooseFiles) {
  return extensions.some((extension) => fileExtension(file_name) === extension.toLowerCase());
}

/** Newest first. Callers may offer all revisions, or only each branch tip. */
export function choiceRevisions(
  project: Pick<Project, "id" | "title">,
  history: ProjectHistory,
  choice: ChooseFiles,
): (SavedRevision & { readonly savedAt: string })[] {
  return history.files
    .flatMap((file) =>
      (choice.history ? file.revisions : tips(file))
        .filter((revision) => matchesChoice(revision, choice))
        .map((revision) => ({ ...savedRevision(project, file, revision), savedAt: revision.saved_at })),
    )
    .sort((one, other) => Date.parse(other.savedAt) - Date.parse(one.savedAt));
}
