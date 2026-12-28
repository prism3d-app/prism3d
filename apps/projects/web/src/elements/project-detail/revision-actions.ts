import { html, type LitElement, nothing } from "lit";
import type { FileActions } from "../../intake/file-actions";
import type { DetailContext, DetailDialogs } from "./dialogs";
import { EditorLinks } from "./editor-links";
import type { FileMetadata } from "./file-metadata";
import { type RevisionTarget, revisionLabel } from "./history";
import { formatOf } from "./preview/format";

export class RevisionActions {
  private readonly editors: EditorLinks;

  constructor(
    host: LitElement,
    private readonly dialogs: DetailDialogs,
    private readonly intake: FileActions,
    private readonly metadata: FileMetadata,
  ) {
    this.editors = new EditorLinks(host);
  }

  render(context: DetailContext, target: RevisionTarget, fileId: string, lineage: boolean) {
    const label = revisionLabel(target);
    const open = (kind: "preview" | "trace" | "inputs", event: Event) =>
      this.dialogs.action(kind, target, event, context);
    return html`
      ${this.editorLinks(context, target, fileId, label)}
      ${
        formatOf(target.revision.file_name)
          ? dialogButton("Preview", `Preview ${label}`, (event) => open("preview", event))
          : html`<span class="projects-project-detail-meta">Preview not supported</span>`
      }
      ${lineage ? dialogButton("Trace", `Trace ${label}`, (event) => open("trace", event)) : nothing}
      ${
        lineage && context.project.can_move && target.revision.derivation === null
          ? dialogButton("Record inputs", `Record inputs for ${label}`, (event) => open("inputs", event))
          : nothing
      }
      ${this.writes(context.project, target)}`;
  }

  private editorLinks(
    { project, runtime }: DetailContext,
    { revision }: RevisionTarget,
    fileId: string,
    label: string,
  ) {
    if (project.revision_id === revision.id && !project.original) return nothing;
    return this.editors.render(
      runtime,
      { projectId: project.id, fileId, revisionId: revision.id },
      revision.file_name,
      label,
    );
  }

  private writes(project: DetailContext["project"], target: RevisionTarget) {
    if (!project.can_move) return nothing;
    return html`${this.intake.action(project, target)}${this.intake.forkAction(project, target)}
      ${typeof target.revision.pinned === "boolean" ? this.metadata.pin(project, target) : nothing}`;
  }
}

function dialogButton(text: string, label: string, open: (event: Event) => void) {
  return html`<button type="button" class="projects-project-detail-chip" aria-haspopup="dialog" aria-label=${label} @click=${open}>${text}</button>`;
}
