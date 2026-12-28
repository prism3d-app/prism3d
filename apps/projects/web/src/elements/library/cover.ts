import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html } from "lit";
import { coverPath, type Project } from "../../screen/library";
import { projectAsset } from "../../screen/ui";
import { discoveryPreview } from "../../screen/web-url";

export type Cover = {
  page: Document;
  runtime: BrowserRuntime | undefined;
  failed: ReadonlySet<string>;
  onError: (source: string) => void;
};

const art = {
  idea: {
    label: "Idea",
    path: "M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z",
  },
  link: { label: "Saved link", path: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM16 8l-2 6-6 2 2-6 6-2Z" },
  missing: {
    label: "No preview",
    path: "M3 7a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 4h18",
  },
};

function fallback({ revision_id, source_url }: Project) {
  const { label, path } = revision_id !== null ? art.missing : source_url ? art.link : art.idea;
  return html`<span class="projects-library-placeholder">
    <svg class="projects-library-placeholder-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"
      stroke-linecap="round" stroke-linejoin="round"><path d=${path}></path></svg>
    <span class="projects-library-placeholder-label">${label}</span>
  </span>`;
}

export function projectCover(project: Project, { page, runtime, failed, onError }: Cover) {
  // A fileless idea or saved link never loads an image from the source listing.
  const embedded = project.details?.has_cover ? projectAsset(page, coverPath(project.id), runtime) : undefined;
  const sources = project.revision_id === null ? [] : [embedded, discoveryPreview(project.discovery?.thumbnail_url)];
  const source = sources.find((url) => url && !failed.has(url));
  return html`<div class="projects-library-cover" aria-hidden="true">
    ${
      source
        ? html`<img class="projects-library-cover-image" src=${source} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"
            @error=${() => onError(source)}>`
        : fallback(project)
    }
  </div>`;
}
