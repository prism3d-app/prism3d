import { html, nothing } from "lit";
import { libraryDownload } from "../../open/library";
import type { OpenModel, OpenResult } from "../../open/open-model";
import { refusal } from "./refusal";
import picture from "./spool-holder.svg?url&no-inline";

const cancel = (back: () => void) => html`<button type="button" data-action="secondary" @click=${back}>Cancel</button>`;

export function sources(device: () => void, library: (() => void) | undefined) {
  return html`
    <section class="slicer-page-card" aria-label="Open in Slicer">
      <img class="slicer-page-picture" src=${picture} alt="" width="218" height="139">
      <h2 class="slicer-page-title">Open in Slicer</h2>
      <p class="slicer-page-note slicer-page-intro">Open a 3MF with its plates, or start a new plate with an STL, STEP or CAD part.</p>
      <div class="slicer-page-actions">
        ${library ? html`<button type="button" data-action="primary" data-from-library @click=${library}>From Library</button>` : nothing}
        <button type="button" data-action="secondary" @click=${device}>From this device</button>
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

interface Recovery {
  readonly retry: () => void;
  readonly choose: () => void;
  readonly back: () => void;
  readonly cadHref: string | undefined;
}

function primary(status: OpenResult["status"], { retry, cadHref }: Recovery) {
  if (status === "failed" || status === "library-unavailable") {
    return html`<button type="button" data-action="primary" @click=${retry}>Try again</button>`;
  }
  if ((status === "no-result" || status === "out-of-date") && cadHref) {
    return html`<a class="link-chip" href=${cadHref}>Open in CAD</a>`;
  }
  return nothing;
}

export function failed(model: OpenModel, shown: Exclude<OpenResult, { status: "ready" }>, actions: Recovery) {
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
        ${original ? html`<a class="link-chip" href=${original} download>Download this revision</a>` : nothing}
        <button type="button" data-action=${best === nothing ? "primary" : "secondary"}
          @click=${actions.choose}>Choose another file</button>
        ${best === nothing ? cancel(actions.back) : nothing}
      </div>
    </section>`;
}

export function openedIdentity(model: OpenModel, back: () => void) {
  const saved = model.library?.saved;
  return html`
    <div class="slicer-page-identity">
      <span class="slicer-page-name">${model.name}</span>
      <span class="slicer-page-caption">${saved ? `${saved.projectTitle} / Revision ${saved.revision}` : "Browser copy / Not in Library"}</span>
    </div>
    <button type="button" data-action="secondary" @click=${back}>Open…</button>`;
}
