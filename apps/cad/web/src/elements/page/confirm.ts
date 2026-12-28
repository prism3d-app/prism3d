import { html, render } from "lit";

export interface Question {
  readonly title: string;
  readonly detail: string;
  /** What the button that goes ahead says. */
  readonly action: string;
}

export const discarding = (name: string): Question => ({
  title: `Discard ${name}?`,
  detail: "This design is only in this browser. Discarding it deletes your only copy. You can’t undo this.",
  action: "Discard",
});

export const closing = (name: string): Question => ({
  title: `Close ${name}?`,
  detail: "This browser couldn’t keep your changes. Closing the design deletes them. You can’t undo this.",
  action: "Close design",
});

/** Asks before the only copy of a design is deleted. Escape means Cancel. */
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

  ask({ title, detail, action }: Question, goAhead: () => void) {
    const dialog = this.#dialog;
    const accept = () => {
      dialog.close();
      goAhead();
    };
    render(
      html`<h2 class="cad-page-confirm-title" id="cad-page-confirm-title">${title}</h2>
        <p class="cad-page-note" id="cad-page-confirm-detail">${detail}</p>
        <div class="cad-page-confirm-actions">
          <button type="button" data-action="secondary" @click=${accept}>${action}</button>
          <button type="button" data-action="secondary" autofocus @click=${() => dialog.close()}>Cancel</button>
        </div>`,
      dialog,
    );
    this.root.append(dialog);
    dialog.showModal();
  }

  close() {
    if (this.#dialog.open) this.#dialog.close();
  }
}
