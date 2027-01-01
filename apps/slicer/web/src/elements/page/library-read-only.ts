import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { libraryDownload } from "../../open/library";
import { libraryEditing } from "../../open/library-editing";
import { currentLibraryRevision } from "../../open/library-save";
import type { OpenModel } from "../../open/open-model";

export function libraryReadOnly(runtime: BrowserRuntime, model: OpenModel | undefined) {
  if (model?.shown.status !== "ready") return nothing;
  const editor = libraryEditing(model);
  if (!editor?.readOnly) return nothing;
  const revision = currentLibraryRevision(model, runtime)?.revision;
  const download = model.library && libraryDownload(model.library);
  const locked = editor.state === "locked";
  const detail = locked
    ? `Read only · Someone else is editing this file. You can view or download revision ${revision} and slice it if you have write access.`
    : editor.state === "preview"
      ? "Draft recovered · Start editing to request the Library edit lock."
      : "Read only · Slicer couldn’t check the Library edit lock.";
  return html`<div class="slicer-page-library-read-only" role="status">
    <span>${detail}</span>
    ${download ? html`<a class="link-chip" href=${download} download>Download revision</a>` : nothing}
    <button type="button" data-action="secondary" @click=${() => void editor.confirm()}>
      ${editor.state === "preview" ? "Start editing" : "Try editing"}</button>
  </div>`;
}
