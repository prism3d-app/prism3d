import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import { libraryDownload } from "../../open/library";
import { currentLibraryRevision } from "../../open/library-save";
import type { OpenModel, OpenResult } from "../../open/open-model";
import { isToolpathRefusal } from "../../toolpath/format";
import { refusal } from "./refusal";
import picture from "./spool-holder.svg?url&no-inline";
import { failedToolpath } from "./toolpath-cards";

const cancel = (back: () => void) => html`<button type="button" data-action="secondary" @click=${back}>Cancel</button>`;

export function tooNarrow(runtime: BrowserRuntime, page: Document) {
  return html`<div class="slicer-page-phone" data-screen="phone">
    <p class="slicer-page-label">Workspace　/　Slicer</p>
    <h1>The slicer needs a larger screen</h1>
    ${
      runtime.apiBase("projects")
        ? html`<a class="link" href=${appHref("/workspace/library", page)}>← Library</a>`
        : nothing
    }
    <section class="card slicer-page-narrow">
      <h2 class="slicer-page-subtitle">Open this on a computer</h2>
      <p class="slicer-page-note">Plates can’t be prepared on a phone. Open this link on a computer.</p>
    </section>
    ${
      runtime.apiBase("help")
        ? html`<a class="link" href=${appHref("/help/slicer/open-model", page)}>Slicer guide</a>`
        : nothing
    }
  </div>`;
}

export function sources(device: () => void, library: (() => void) | undefined) {
  return html`
    <section class="slicer-page-card" aria-label="Open in Slicer">
      <img class="slicer-page-picture" src=${picture} alt="" width="218" height="139">
      <h2 class="slicer-page-title">Open in Slicer</h2>
      <p class="slicer-page-note slicer-page-intro">Open a 3MF with its plates, start a new plate with an STL, STEP or CAD part, or preview a supported G-code file.</p>
      <div class="slicer-page-actions">
        ${library ? html`<button type="button" data-action="primary" data-slicer-focus="library" @click=${library}>From Library</button>` : nothing}
        <button type="button" data-action="secondary" data-slicer-focus="device" @click=${device}>From this device</button>
      </div>
    </section>`;
}

export function opening(name: string, receiving: boolean, back: () => void) {
  return html`
    <section class="slicer-page-card">
      <h2 class="slicer-page-heading">Opening ${name}…</h2>
      <p class="slicer-page-note">${receiving ? "Reading this revision from Library…" : "Reading geometry…"}</p>
      <progress class="slicer-page-progress" aria-label="Opening ${name}"></progress>
      <p class="slicer-page-caption">You can cancel while the file opens.</p>
      ${cancel(back)}
    </section>`;
}

export interface Recovery {
  readonly retry: () => void;
  readonly choose: () => void;
  readonly back: () => void;
  readonly cadHref: string | undefined;
}

function primary(status: OpenResult["status"], { retry, cadHref }: Recovery) {
  if (status === "failed" || status === "library-unavailable" || status === "library-access") {
    return html`<button type="button" data-action="primary" @click=${retry}>Try again</button>`;
  }
  if ((status === "no-result" || status === "out-of-date") && cadHref) {
    return html`<a class="link" href=${cadHref}>Open in CAD</a>`;
  }
  return nothing;
}

export function failed(
  model: OpenModel,
  shown: Exclude<OpenResult, { status: "ready" | "toolpath" }>,
  actions: Recovery,
) {
  if (isToolpathRefusal(shown) || model.toolpath) return failedToolpath(shown.status, model.deviceToolpath, actions);
  return failedModel(model, shown, actions);
}

function failedModel(model: OpenModel, shown: Parameters<typeof refusal>[0], actions: Recovery) {
  const message = refusal(shown);
  const best = primary(shown.status, actions);
  const library = model.library;
  const original = library && shown.status !== "library-access" ? libraryDownload(library) : undefined;
  return html`
    <section class="slicer-page-card" role="alert" data-error=${shown.status}>
      <h2 class="slicer-page-error">${message.title ?? model.name}</h2>
      ${message.title ? html`<p class="slicer-page-note">${model.name}</p>` : nothing}
      <p class="slicer-page-note">${message.detail}</p>
      <div class="slicer-page-actions">
        ${best}
        ${original ? html`<a class="link" href=${original} download>Download this revision</a>` : nothing}
        <button type="button" data-action=${best === nothing ? "primary" : "secondary"}
          @click=${actions.choose}>Choose another file</button>
        ${best === nothing ? cancel(actions.back) : nothing}
      </div>
    </section>`;
}

export function openedIdentity(model: OpenModel, runtime: BrowserRuntime, back: () => void) {
  const saved = currentLibraryRevision(model, runtime);
  const original = model.toolpath && model.library && libraryDownload(model.library);
  return html`
    <div class="slicer-page-identity">
      <span class="slicer-page-name slicer-page-identity-line" title=${saved?.fileName ?? model.name}>${saved?.fileName ?? model.name}</span>
      <span class="slicer-page-caption slicer-page-identity-line">${saved ? `${saved.projectTitle} / ${model.toolpath ? "Sliced revision" : "Revision"} ${saved.revision}` : "Browser copy / Not in Library"}</span>
    </div>
    <button type="button" data-action="secondary" @click=${back}>Open…</button>
    ${original && model.shown.status !== "library-access" ? html`<a class="link" href=${original} download>Download</a>` : nothing}`;
}
