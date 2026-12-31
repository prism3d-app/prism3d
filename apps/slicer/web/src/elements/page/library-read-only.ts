import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { libraryDownload } from "../../open/library";
import { libraryEditing } from "../../open/library-editing";
import { currentLibraryRevision } from "../../open/library-save";
import type { OpenModel } from "../../open/open-model";

export function libraryReadOnly(runtime: BrowserRuntime, model: OpenModel | undefined) {
  if (model?.shown.status !== "ready") return nothing;
  const editor = libraryEditing(model);
  if (editor?.state !== "locked") return nothing;
  const revision = currentLibraryRevision(model, runtime)?.revision;
  const download = model.library && libraryDownload(model.library);
  return html`<div class="slicer-page-library-read-only" role="status">
    <span>Read only · Someone else is editing this file.
      You can view or download revision ${revision} and slice it if you have write access.</span>
    ${download ? html`<a class="link-chip" href=${download} download>Download revision</a>` : nothing}
    <button type="button" data-action="secondary" @click=${() => void editor.confirm()}>Try editing</button>
  </div>`;
}
