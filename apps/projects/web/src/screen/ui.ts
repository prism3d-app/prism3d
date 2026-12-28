import { runtimeFor } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { helpHref } from "../../../../../shared/web/src/help/addresses";
import { settingsHelp } from "../../manifest.json";
import { DISCOVER, IMPORT_PROJECT, type ImportContext, LIBRARY, projectLink } from "./navigation";
import { projectsOwner } from "./owner";

export const banner = (content: unknown, code?: string, ownedClass = "project-banner") =>
  html`<p class=${`banner ${ownedClass}`} role="alert" data-error=${code ?? nothing}>${content}</p>`;

export function storageSetup(page: Document) {
  return html`Ask an Admin to check Settings → Library → Storage locations to enable imports.
    <a class="link-chip" href=${helpHref(settingsHelp["storage-locations"], undefined, page)}>Set up Library</a>`;
}

export const pageHeader = (title: string, action: unknown = nothing) =>
  html`<header class="heading project-page-heading"><h1>${title}</h1>${action}</header>`;

export function librarySections(discover = false, className = "project-chip") {
  return html`<nav class="project-chips" aria-label="Library">
    ${projectLink(LIBRARY, "Projects", { className, current: !discover })}
    ${projectLink(DISCOVER, "Discover", { className, current: discover })}
  </nav>`;
}

export function importLink(importContext?: ImportContext, className = "project-open") {
  return projectLink(
    importContext ? `${IMPORT_PROJECT}?source=listing` : IMPORT_PROJECT,
    importContext ? "Import 3MF" : "Add to Library",
    { className, importContext },
  );
}

export function projectAsset(page: Document, path: string, runtime = runtimeFor(page)) {
  const base = runtime.apiBase(projectsOwner.id);
  return base && `${base}${path}`;
}
