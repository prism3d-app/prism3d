import { html, nothing } from "lit";
import { revisionCredit } from "../../project-files/credit";
import type { FileRevision } from "../../project-files/file-api";
import type { Project } from "../../screen/library";
import { projectAddress, projectLink } from "../../screen/navigation";
import { fragmentHref } from "./fragments";

export function initialCredit(project: Project) {
  if (project.revision_id === null && !project.source_url) return nothing;
  return html`${project.license ? html`<dl class="projects-project-detail-license"><dt>License</dt><dd>${project.license}</dd></dl>` : nothing}
    <p class="projects-project-detail-meta">${
      project.revision_id === null
        ? "Credit and license here describe the saved link, not any attached files."
        : "Credit, source and license here refer only to the initial save."
    }</p>`;
}

export function revisionOrigin(revision: FileRevision, label: string) {
  const source = revision.source_revision;
  return html`${
    source
      ? projectLink(
          `${projectAddress(source.project_id)}${fragmentHref("revision", source.revision_id)}`,
          "View source revision",
        )
      : nothing
  }${revisionCredit(revision.attribution, label)}`;
}
