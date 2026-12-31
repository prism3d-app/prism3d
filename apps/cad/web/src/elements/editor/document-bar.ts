import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, nothing, type TemplateResult } from "lit";
import type { OpenDesign } from "../../open/open-design";
import { downloadHref } from "../../open/saved-design";

interface Actions {
  readonly canSave: boolean;
  readonly modeling: boolean;
  readonly open: () => void;
  readonly save: () => void;
}

function origin({ saved, isFromDevice, isAtRisk, temporary }: OpenDesign) {
  if (saved) {
    const { projectTitle, revision, branchedFrom } = saved;
    const place = `${projectTitle} / Revision ${revision}`;
    return branchedFrom ? `${place} · Branched from revision ${branchedFrom}` : place;
  }
  if (isAtRisk || temporary) return "Only in this tab";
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

function last(design: OpenDesign, runtime: () => BrowserRuntime, { canSave, modeling, save }: Actions) {
  if (design.shown.unavailable) return nothing;
  const { saved, editing } = design;
  if (editing?.readOnly && saved) {
    const href = downloadHref(runtime(), saved);
    return href ? html`<a class="cad-editor-download" href=${href} download=${saved.fileName}>Download</a>` : nothing;
  }
  return canSave ? saveButton(design, modeling, save) : nothing;
}

function saveButton(design: OpenDesign, modeling: boolean, save: () => void) {
  const disabled = design.isSaved || modeling || design.agent.busy;
  return html`<button type="button" data-action="primary" ?disabled=${disabled} @click=${save}>
    ${design.saved ? "Save revision" : "Save"}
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
      ${changes(design, actions.modeling || design.agent.busy)}
      <button type="button" data-action="secondary" ?disabled=${actions.modeling} @click=${actions.open}>Open…</button>
      ${last(design, runtime, actions)}
    </header>`;
}

export function editorTools(
  hasPanel: boolean | undefined,
  togglePanel: () => void,
  tools: readonly (TemplateResult | symbol)[],
) {
  return html`<div class="cad-editor-tools" role="toolbar" aria-label="Tools">
    ${hasPanel === undefined ? nothing : html`<button type="button" class="chip" @click=${togglePanel}>${hasPanel ? "Hide steps" : "Show steps"}</button>`}
    ${tools}
  </div>`;
}

export function editorStatus(hasPanel: boolean, units: string, details: TemplateResult | typeof nothing) {
  return html`<footer class="cad-editor-status">
    ${details}
    <p class="cad-editor-note cad-editor-shortcut">
      <kbd class="cad-editor-key">Shift+H</kbd> ${hasPanel ? "Hide panels" : "Show panels"}
    </p>
    <p class="cad-editor-note">${units}</p>
  </footer>`;
}

const typing = "input, textarea, select, [contenteditable]";

export function isPanelShortcut({ key, shiftKey, ctrlKey, altKey, metaKey, repeat, target }: KeyboardEvent) {
  if (key !== "H" || !shiftKey || ctrlKey || altKey || metaKey || repeat) return false;
  return !(target instanceof Element && target.closest(typing));
}
