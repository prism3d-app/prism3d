import { html, render } from "lit";

/** Asks before the person loses their changes. Escape means Stay, and so does everything but Leave. */
export class LeavePrompt {
  readonly #dialog: HTMLDialogElement;

  constructor(
    private readonly root: HTMLElement,
    stayed: () => void,
  ) {
    this.#dialog = root.ownerDocument.createElement("dialog");
    this.#dialog.className = "leave-prompt";
    this.#dialog.setAttribute("role", "alertdialog");
    this.#dialog.setAttribute("aria-labelledby", "leave-prompt-title");
    this.#dialog.setAttribute("aria-describedby", "leave-prompt-detail");
    this.#dialog.addEventListener("close", () => {
      // The browser reports a close on its next frame. By then the prompt can be open again.
      if (this.#dialog.open) return;
      this.#dialog.remove();
      stayed();
    });
  }

  /** Asking again while it is open replaces the destination. */
  ask(leave: () => void) {
    const dialog = this.#dialog;
    render(
      html`<h2 id="leave-prompt-title">Leave without saving?</h2>
        <p id="leave-prompt-detail">If you leave, your changes to this page will be lost.</p>
        <div class="leave-prompt-actions">
          <button type="button" data-action="primary" autofocus @click=${() => dialog.close()}>Stay</button>
          <button type="button" data-action="secondary" @click=${() => {
            dialog.close();
            leave();
          }}>Leave without saving</button>
        </div>`,
      dialog,
    );
    if (dialog.open) return;
    this.root.append(dialog);
    dialog.showModal();
  }

  close() {
    if (this.#dialog.open) this.#dialog.close();
  }
}
