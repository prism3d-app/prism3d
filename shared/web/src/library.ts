/** The Projects chooser publishes this exact revision, not a pointer to the latest file. */
export interface SavedRevision {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly fileId: string;
  readonly revisionId: string;
  readonly revision: number;
  readonly fileName: string;
  readonly branchedFrom?: number;
}

/** Input to `projects-choose-file`. The chooser owns its catalog and rendered rows. */
export interface ChooseFiles {
  readonly extensions: readonly string[];
  readonly noun: string;
  readonly history?: boolean;
}

/** The address carries identities only. Projects resolves the file name and revision number under current access. */
export type RevisionSelection = Pick<SavedRevision, "projectId" | "fileId" | "revisionId">;
export type LibraryEditor = "cad" | "slicer";

export const slicerModelExtensions = ["3mf", "stl", "step", "stp", "cad"] as const;
export const libraryEditorChoices = {
  cad: { extensions: ["cad"], noun: "CAD design" },
  slicer: { extensions: [...slicerModelExtensions, "gcode"], noun: "file Slicer can open", history: true },
} as const satisfies Record<LibraryEditor, ChooseFiles>;

export function fileExtension(name: string) {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function supportsRevision(editor: LibraryEditor, name: string) {
  return libraryEditorChoices[editor].extensions.some((extension) => extension === fileExtension(name));
}

export function revisionEditorPath(editor: LibraryEditor, { projectId, fileId, revisionId }: RevisionSelection) {
  const query = new URLSearchParams({ project: projectId, file: fileId, revision: revisionId });
  return `/workspace/${editor}?${query}`;
}

/** Undefined means an ordinary editor start; null means an incomplete or invalid handoff. */
export function revisionSelection(search: string): RevisionSelection | null | undefined {
  const query = new URLSearchParams(search);
  const keys = ["project", "file", "revision"];
  if (!keys.some((key) => query.has(key))) return undefined;
  const [projectId, fileId, revisionId] = keys.map((key) => query.getAll(key));
  const valid = (values: string[] | undefined): values is [string] =>
    values?.length === 1 && /^[\w-]{1,128}$/.test(values[0] ?? "");
  if (!valid(projectId) || !valid(fileId) || !valid(revisionId)) return null;
  return { projectId: projectId[0], fileId: fileId[0], revisionId: revisionId[0] };
}

export function sameRevision(selection: RevisionSelection, other: RevisionSelection | undefined) {
  return (
    !!other &&
    selection.projectId === other.projectId &&
    selection.fileId === other.fileId &&
    selection.revisionId === other.revisionId
  );
}

export function revisionOriginal({ projectId, revisionId }: SavedRevision) {
  return `library/${encodeURIComponent(projectId)}/revisions/${encodeURIComponent(revisionId)}/original`;
}
