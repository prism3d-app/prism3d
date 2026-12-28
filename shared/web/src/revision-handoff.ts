import { html, type LitElement } from "lit";
import { appHref } from "./app-path";
import {
  type LibraryEditor,
  libraryEditorChoices,
  revisionSelection,
  type SavedRevision,
  sameRevision,
} from "./library";
import type { BrowserRuntime } from "./runtime";

/** Places the Library-owned exact revision reader without giving it the editor's session or worker. */
export class RevisionHandoff {
  #attempt: symbol | undefined;
  #element: HTMLElement | undefined;
  #failed = false;
  #finished = false;

  constructor(
    private readonly host: LitElement,
    private readonly editor: LibraryEditor,
  ) {}

  get selection() {
    return revisionSelection(this.host.ownerDocument.location.search);
  }

  get waiting() {
    return !this.#finished && this.selection !== undefined;
  }

  finish() {
    this.stop();
    this.#finished = true;
    this.host.requestUpdate();
  }

  stop() {
    this.#attempt = undefined;
    this.#element = undefined;
    this.#failed = false;
  }

  async start(
    runtime: BrowserRuntime,
    open: (saved: SavedRevision) => void,
    current?: { saved: SavedRevision | undefined },
  ) {
    const selection = this.selection;
    const session = runtime.session;
    if (!selection || !session || !this.waiting || this.#attempt) return;
    if (current) {
      if (sameRevision(selection, current.saved)) this.finish();
      return;
    }
    const attempt = Symbol("revision lookup");
    this.#attempt = attempt;
    const active = () => this.#attempt === attempt && this.host.isConnected && runtime.session === session;
    try {
      const element = await runtime.place("projects", "projects-open-revision");
      if (!active()) return;
      element.addEventListener("projects-file-chosen", (event) => {
        if (!active() || event.target !== element || !(event instanceof CustomEvent)) return;
        const saved: SavedRevision | undefined = event.detail;
        if (!sameRevision(selection, saved) || !saved) return;
        this.finish();
        open(saved);
      });
      this.#element = Object.assign(element, { runtime, selection, choice: libraryEditorChoices[this.editor] });
    } catch {
      if (active()) this.#failed = true;
    }
    if (active()) this.host.requestUpdate();
  }

  backLink() {
    const selection = this.selection;
    const path = selection
      ? `/workspace/library/projects/${encodeURIComponent(selection.projectId)}#revision-${encodeURIComponent(selection.revisionId)}`
      : "/workspace/library";
    return html`<a class="link-chip" href=${appHref(path, this.host.ownerDocument)}>Back to Library</a>`;
  }

  render(retry: () => void) {
    const message = !this.selection
      ? html`<p role="alert">This Library revision link is incomplete.</p>`
      : this.#failed
        ? html`<p role="alert">Could not load the Library revision.</p>
            <button type="button" data-action="secondary" @click=${() => {
              this.stop();
              retry();
            }}>Try again</button>`
        : html`<p role="status">Looking up this Library revision…</p>`;
    return html`<section class="card" aria-label="Open a saved revision">
      ${this.#element ?? message}
      ${this.backLink()}
    </section>`;
  }

  occupied(what: string, close: () => void) {
    return html`<section class="card" aria-label="Open a saved revision">
      <h2>There is already ${what} open</h2>
      <p>Close it before opening the selected Library revision.</p>
      <button type="button" data-action="secondary" @click=${close}>Close and open revision</button>
      ${this.backLink()}
    </section>`;
  }
}
