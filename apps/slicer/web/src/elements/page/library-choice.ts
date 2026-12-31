import type { ChooseFiles, SavedRevision } from "@prism3d/shared/library";
import type { BrowserRuntime, Session } from "@prism3d/shared/runtime";
import { html } from "lit";
import { fileExtension, LIBRARY_EXTENSIONS } from "../../open/kinds";

const modelOrToolpath: ChooseFiles = { extensions: LIBRARY_EXTENSIONS, noun: "file Slicer can open", history: true };

export class LibraryChoice {
  #pending: Promise<HTMLElement> | undefined;
  #chooser: HTMLElement | undefined;
  #session: Session | null = null;
  #failed = false;

  constructor(private readonly choice: ChooseFiles = modelOrToolpath) {}

  get active() {
    return this.#pending !== undefined || this.#chooser !== undefined || this.#failed;
  }

  async show(runtime: BrowserRuntime, update: () => void) {
    this.clear();
    const session = runtime.session;
    this.#session = session;
    const pending = runtime.place("projects", "projects-choose-file");
    this.#pending = pending;
    update();
    try {
      const chooser = await pending;
      if (pending === this.#pending && runtime.session === session) {
        this.#chooser = Object.assign(chooser, { runtime, choice: this.choice });
      }
    } catch {
      if (pending === this.#pending) this.#failed = true;
    } finally {
      if (pending === this.#pending) {
        this.#pending = undefined;
        update();
      }
    }
  }

  clear() {
    this.#pending = undefined;
    this.#chooser = undefined;
    this.#session = null;
    this.#failed = false;
  }

  chosen(event: CustomEvent<SavedRevision>, runtime: BrowserRuntime) {
    if (!this.#chooser || event.target !== this.#chooser) return;
    if (runtime.session !== this.#session) return;
    const picked = event.detail;
    if (!this.choice.extensions.some((extension) => extension === fileExtension(picked.fileName))) return;
    return picked;
  }

  render(cancel: () => void, retry: () => void, choose: (event: CustomEvent<SavedRevision>) => void) {
    return html`<div class="slicer-page-library">
      <section class="slicer-page-card slicer-page-chooser" aria-label="Open from Library"
        @projects-choose-cancel=${cancel} @projects-file-chosen=${choose}>
        ${
          this.#chooser ??
          html`
          <h2 class="slicer-page-heading">Open from Library</h2>
          ${
            this.#failed
              ? html`<p role="alert" class="slicer-page-note">The Library chooser could not load.</p>
              <button type="button" data-action="primary" @click=${retry}>Try again</button>`
              : html`<p role="status" class="slicer-page-note">Loading…</p>`
          }
          <button type="button" data-action="secondary" @click=${cancel}>Cancel</button>
        `
        }
      </section>
    </div>`;
  }
}
