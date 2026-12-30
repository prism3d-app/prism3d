import { html, nothing, render } from "lit";
import { edited } from "../../drafts/ago";
import type { Draft } from "../../drafts/drafts";
import type { SavedDesign } from "../../open/saved-design";

export interface Question {
  readonly title: string;
  readonly detail: string;
  /** What the button that goes ahead says. */
  readonly action: string;
  /** Lines about the design. */
  readonly about?: readonly string[];
  /** Nothing is lost by going ahead, so that is the first choice. This is what the other button says. */
  readonly otherwise?: string;
}

export const discarding = ({ name, saved }: Draft): Question => ({
  title: saved ? `Discard your changes to ${name}?` : `Discard ${name}?`,
  detail: saved
    ? `These changes are only in this browser. Revision ${saved.revision} stays in Library. You can’t undo this.`
    : "This design is only in this browser. Discarding it deletes your only copy. You can’t undo this.",
  action: "Discard",
});

/** Asked about changes to a design in Library. */
export const resuming = ({ editedAt }: Draft, { fileName, revision, projectTitle }: SavedDesign): Question => ({
  title: "Resume your changes?",
  about: [`${fileName} · Revision ${revision}`, `${projectTitle} · ${edited(editedAt)}`],
  detail: "Your changes were kept in this browser.",
  action: "Resume editing",
  otherwise: "Not now",
});

export const closing = (name: string, temporary: boolean): Question => ({
  title: `Close ${name}?`,
  detail: temporary
    ? "Your changes are only in this tab. Save to Library to keep them before closing the design."
    : "This browser couldn’t keep your changes. Closing the design deletes them. You can’t undo this.",
  action: "Close design",
});

/** Asks before the only copy of a design is deleted, and whether to go on with one. Escape does neither. */
export class Confirm {
  readonly #dialog: HTMLDialogElement;

  constructor(private readonly root: HTMLElement) {
    this.#dialog = root.ownerDocument.createElement("dialog");
    this.#dialog.className = "cad-page-confirm";
    this.#dialog.setAttribute("role", "alertdialog");
    this.#dialog.setAttribute("aria-labelledby", "cad-page-confirm-title");
    this.#dialog.setAttribute("aria-describedby", "cad-page-confirm-detail");
    // The browser reports a close on its next frame. By then the question can be open again.
    this.#dialog.addEventListener("close", () => this.#dialog.open || this.#dialog.remove());
  }

  ask({ title, about, detail, action, otherwise }: Question, goAhead: () => void, decline?: () => void) {
    const dialog = this.#dialog;
    const closeAnd = (act?: () => void) => () => {
      dialog.close();
      act?.();
    };
    render(
      html`<h2 class="cad-page-confirm-title" id="cad-page-confirm-title">${title}</h2>
        ${about ? html`<div class="cad-page-confirm-about">${about.map((line) => html`<p>${line}</p>`)}</div>` : nothing}
        <p class="cad-page-note" id="cad-page-confirm-detail">${detail}</p>
        <div class="cad-page-confirm-actions">
          <button type="button" data-action=${otherwise ? "primary" : "secondary"} ?autofocus=${Boolean(otherwise)}
            @click=${closeAnd(goAhead)}>${action}</button>
          <button type="button" data-action="secondary" ?autofocus=${!otherwise}
            @click=${closeAnd(decline)}>${otherwise ?? "Cancel"}</button>
        </div>`,
      dialog,
    );
    this.root.append(dialog);
    if (!dialog.open) dialog.showModal();
  }

  close() {
    if (this.#dialog.open) this.#dialog.close();
  }
}
