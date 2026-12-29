import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import type { OpenDesign } from "../../open/open-design";
import { downloadHref } from "../../open/saved-design";

interface Actions {
  readonly canSave: boolean;
  readonly sketching: boolean;
  readonly open: () => void;
  readonly save: () => void;
}

function origin({ saved, isFromDevice, isAtRisk }: OpenDesign) {
  if (saved) {
    const { projectTitle, revision, branchedFrom } = saved;
    const place = `${projectTitle} / Revision ${revision}`;
    return branchedFrom ? `${place} · Branched from revision ${branchedFrom}` : place;
  }
  if (isAtRisk) return "Only in this tab";
  return isFromDevice ? "From this device" : "Only in this browser";
}

function status({ saved, isSaved }: OpenDesign) {
  if (!saved) return "Not saved yet";
  if (!isSaved) return "Unsaved changes";
  return saved.branchedFrom ? "Branch saved" : "Saved to Library";
}

function changes(design: OpenDesign, busy: boolean) {
  const { canUndo, canRedo, unavailable } = design.shown;
  if (unavailable) return html`<p class="cad-editor-note">View only</p>`;
  if (design.editing?.readOnly) return html`<p class="cad-editor-note">Read only</p>`;
  return html`
    <button type="button" data-action="secondary" ?disabled=${!canUndo || busy} @click=${design.undo}>Undo</button>
    <button type="button" data-action="secondary" ?disabled=${!canRedo || busy} @click=${design.redo}>Redo</button>
    <p class="cad-editor-note" role="status">${status(design)}</p>`;
}

function last(design: OpenDesign, runtime: () => BrowserRuntime, { canSave, sketching, save }: Actions) {
  if (design.shown.unavailable) return nothing;
  const { saved, editing } = design;
  if (editing?.readOnly && saved) {
    const href = downloadHref(runtime(), saved);
    return href ? html`<a class="cad-editor-download" href=${href} download=${saved.fileName}>Download</a>` : nothing;
  }
  if (!canSave) return nothing;
  return html`<button type="button" data-action="primary" ?disabled=${design.isSaved || sketching} @click=${save}>
    ${saved ? "Save revision" : "Save"}
  </button>`;
}

/** Document actions stay separate from the temporary modeling tool. */
export function documentBar(design: OpenDesign, runtime: () => BrowserRuntime, actions: Actions) {
  return html`
    <header class="cad-editor-bar">
      <h1 class="cad-editor-app" tabindex="-1">CAD</h1>
      <div class="cad-editor-document">
        <p class="cad-editor-name">${design.name}</p>
        <p class="cad-editor-note">${origin(design)}</p>
      </div>
      ${changes(design, actions.sketching)}
      <button type="button" data-action="secondary" ?disabled=${actions.sketching} @click=${actions.open}>Open…</button>
      ${last(design, runtime, actions)}
    </header>`;
}
