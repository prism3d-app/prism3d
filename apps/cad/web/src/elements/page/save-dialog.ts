import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, LitElement, render } from "lit";
import type { OpenDesign } from "../../open/open-design";
import { bodyCount, type SavedDesign } from "../../open/saved-design";

/** What Projects tells once the design is in Library. `file` is the one it was given. */
type NewlySaved = SavedDesign & { readonly file: Blob };

/** The form from Projects, and whether the person still has it open. */
interface Saving {
  readonly tag: keyof typeof forms;
  readonly form: HTMLElement & { cancel?: () => void; save?: () => void };
  isOpen: boolean;
}

/** A design keeps its form while the page is away: a save goes on, and one without an answer is asked about again. */
const savings = new WeakMap<OpenDesign, Saving>();

/** What each form is told every time it opens. */
const forms = {
  "projects-save-file": ({ shown }: OpenDesign) => ({ summary: bodyCount(shown) }),
  "projects-save-revision": ({ saved, editing }: OpenDesign) => ({ from: saved, lockSession: editing?.session }),
};

/** The first save has a form of its own. */
async function start(runtime: BrowserRuntime, design: OpenDesign) {
  const tag = design.saved ? "projects-save-revision" : "projects-save-file";
  const before = savings.get(design);
  if (before?.tag === tag) return before;
  const form: Saving["form"] = await runtime.place("projects", tag);
  const { name, isOwnDesign } = design;
  Object.assign(form, { runtime, extension: "cad", noun: "design", name, isOwnDesign, give: () => design.pack() });
  const saving: Saving = { tag, form, isOpen: false };
  form.addEventListener("projects-file-saved", ({ detail: { file, ...saved } }) => {
    saving.isOpen = false;
    design.setSaved(saved, file);
  });
  form.addEventListener("projects-save-cancel", () => {
    saving.isOpen = false;
  });
  savings.set(design, saving);
  return saving;
}

/** Saves the design in the form from Projects, which asks where to when it is new. */
export class SaveDialog {
  readonly #dialog: HTMLDialogElement;
  #form: Saving["form"] | undefined;

  /** `saved` is called once the design is in Library. */
  constructor(
    private readonly root: HTMLElement,
    saved: () => void,
  ) {
    const dialog = root.ownerDocument.createElement("dialog");
    this.#dialog = dialog;
    dialog.className = "cad-page-confirm";
    dialog.setAttribute("aria-label", "Save design");
    dialog.addEventListener("projects-save-cancel", () => this.close());
    dialog.addEventListener("projects-file-saved", () => {
      this.close();
      saved();
    });
    // Escape is the form's own Cancel, which does nothing while it saves.
    dialog.addEventListener("cancel", (event) => {
      if (!this.#form?.cancel) return;
      event.preventDefault();
      this.#form.cancel();
    });
    // The browser reports a close on its next frame. By then it can be open again.
    dialog.addEventListener("close", () => dialog.open || dialog.remove());
  }

  /** `isWanted` says whether the design is still shown once the form has arrived. */
  async open(runtime: BrowserRuntime, design: OpenDesign, isWanted: () => boolean) {
    let saving: Saving | undefined;
    try {
      saving = await start(runtime, design);
    } catch (error) {
      console.error(error);
    }
    if (!isWanted() || this.#dialog.open) return;
    if (!saving) return this.#show(undefined, this.#notLoaded());
    saving.isOpen = true;
    Object.assign(saving.form, forms[saving.tag](design));
    // A revision is saved without a question.
    if (design.saved) saving.form.save?.();
    await this.#show(saving.form, saving.form);
  }

  /** The page was away while the person had it open. */
  resume(design: OpenDesign) {
    const saving = savings.get(design);
    if (saving?.isOpen && !this.#dialog.open) void this.#show(saving.form, saving.form);
  }

  close() {
    if (this.#dialog.open) this.#dialog.close();
  }

  /** The form renders first, so that the browser finds what to focus. */
  async #show(form: Saving["form"] | undefined, content: unknown) {
    this.#form = form;
    render(content, this.#dialog);
    this.root.append(this.#dialog);
    if (form instanceof LitElement) await form.updateComplete;
    if (this.#dialog.isConnected && !this.#dialog.open) this.#dialog.showModal();
  }

  #notLoaded() {
    return html`
      <h2 class="cad-page-confirm-title">Could not save</h2>
      <p class="cad-page-note">Library could not be loaded. Reload the page to try again.</p>
      <div class="cad-page-confirm-actions">
        <button type="button" data-action="secondary" @click=${() => this.close()}>Close</button>
      </div>`;
  }
}

declare global {
  interface HTMLElementEventMap {
    "projects-file-saved": CustomEvent<NewlySaved>;
  }
}
