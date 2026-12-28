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

export function revisionOriginal({ projectId, revisionId }: SavedRevision) {
  return `library/${encodeURIComponent(projectId)}/revisions/${encodeURIComponent(revisionId)}/original`;
}
