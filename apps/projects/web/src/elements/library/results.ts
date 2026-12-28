import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { Project } from "../../screen/library";
import type { LibraryLayout } from "../../screen/library-view";
import { projectAddress, projectLink } from "../../screen/navigation";
import { priorities, stages, statuses } from "../../screen/project-organization";
import {
  fileCount,
  projectDescription,
  projectKind,
  projectPlates,
  projectSource,
} from "../../screen/project-presentation";
import { type Cover, projectCover } from "./cover";

const layouts = { gallery: "Gallery", list: "List" } as const;

export function libraryToolbar(
  layout: LibraryLayout,
  select: (layout: LibraryLayout) => void,
  search: unknown,
  filters: unknown,
) {
  return html`<div class="projects-library-toolbar">
    ${search}
    ${filters}
    <fieldset class="projects-library-views" aria-label="Library view">
      ${(["gallery", "list"] as const).map(
        (choice) => html`<button type="button" class="projects-library-view" aria-pressed=${choice === layout}
          @click=${() => select(choice)}>${layouts[choice]}</button>`,
      )}
    </fieldset>
  </div>`;
}

export function savedProjects(matches: Project[], layout: LibraryLayout, cover: Cover) {
  return html`<ul class="projects-library-items" role="list" data-layout=${layout}>
    ${repeat(
      matches,
      ({ id }) => id,
      (project) => savedProject(project, cover),
    )}
  </ul>`;
}

export function noLibraryMatches(query: string, total: number, showAll: () => void) {
  const heading = query.trim() ? `No matches for “${query.trim()}”` : "No matching projects";
  return html`<div class="card projects-library-panel">
    <h3 class="projects-library-subtitle">${heading}</h3>
    <p class="projects-library-description">Try a different search or change the filters.</p>
    <button type="button" class="projects-library-filter-button projects-library-filter-primary" @click=${showAll}>
      Show all ${total} ${total === 1 ? "project" : "projects"}</button>
  </div>`;
}

function savedProject(project: Project, cover: Cover) {
  const fileless = project.revision_id === null;
  const description = projectDescription(project);
  const kind = projectKind(project);
  const files = project.file_count ?? (fileless ? 0 : 1);
  const facts = projectFacts(project, files, kind);
  const open = fileless ? (project.source_url ? "Open saved link" : "Open idea") : "Open project";
  return html`<li class="projects-library-record">
    ${projectLink(
      projectAddress(project.id),
      html`${projectCover(project, cover)}
        <div class="projects-library-summary">
          <h3 class="projects-library-subtitle">${project.title}</h3>
          ${summaryCredit(project)}
          <p class="projects-library-facts">${facts.map((fact, index) => html`${index ? " · " : nothing}<span>${fact}</span>`)}</p>
          ${description ? html`<p class="projects-library-excerpt">${description}</p>` : nothing}
          <span class="link-chip projects-library-entry-action">${open}</span>
        </div>`,
      { page: cover.page, label: project.title, className: "projects-library-entry" },
    )}
  </li>`;
}

function projectFacts({ organization: { stage, priority, status }, details }: Project, files: number, kind: string) {
  return [
    files ? fileCount(files) : "No files",
    projectPlates(details?.plate_count),
    kind,
    stage && stages[stage],
    priorities[priority],
    statuses[status],
  ].filter(Boolean);
}

function summaryCredit({ source_url, revision_id, creator, license, file_name }: Project) {
  const source = source_url ? projectSource(source_url).name : undefined;
  const credit = [source, creator, license].filter(Boolean).join(" · ");
  const summary = credit || (revision_id !== null ? file_name : undefined);
  return summary ? html`<p class="projects-library-credit">${summary}</p>` : nothing;
}
