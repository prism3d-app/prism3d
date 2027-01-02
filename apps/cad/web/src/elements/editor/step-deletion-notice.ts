import { html, nothing } from "lit";
import type { OpenDesign } from "../../open/open-design";
import type { CadEditor } from "./editor";

interface Deleted {
  readonly open: OpenDesign;
  readonly number: number;
  readonly name: string;
}

/** Undo delete is a shortcut for the one current edit, never for an intervening one. */
export class StepDeletionNotice {
  #deleted: Deleted | undefined;

  constructor(private readonly host: CadEditor) {}

  show(deleted: Deleted) {
    this.#deleted = deleted;
    this.host.requestUpdate();
    void this.host.updateComplete.then(() => {
      if (this.#current() === deleted) this.host.querySelector<HTMLButtonElement>(".cad-editor-undo-delete")?.focus();
    });
  }

  clear() {
    this.#deleted = undefined;
  }

  #current() {
    const deleted = this.#deleted;
    if (!deleted || deleted.open !== this.host.design) return undefined;
    return deleted.open.shown.state.number === deleted.number ? deleted : undefined;
  }

  render() {
    const deleted = this.#current();
    if (!deleted) return nothing;
    const { open, name } = deleted;
    const disabled = !open.shown.canUndo || open.agent.busy || !!open.editing?.readOnly;
    return html`<div class="cad-editor-message" role="status" aria-label="Step deleted">
      <h2 class="cad-editor-section-title">${name} was deleted</h2>
      <button type="button" class="cad-editor-undo-delete" data-action="secondary" ?disabled=${disabled}
        @click=${() => {
          if (this.#current() === deleted) open.undoIfCurrent(deleted.number);
        }}>Undo delete</button>
    </div>`;
  }
}
