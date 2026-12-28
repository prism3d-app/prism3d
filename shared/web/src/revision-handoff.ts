import { html, type LitElement } from "lit";
import { appHref } from "./app-path";
import {
  type LibraryEditor,
  libraryEditorChoices,
  type RevisionSelection,
  revisionSelection,
  type SavedRevision,
  sameRevision,
} from "./library";
import type { BrowserRuntime, Session } from "./runtime";

type Attempt = { runtime: BrowserRuntime; session: Session };
type OpenRevision = (saved: SavedRevision, signal: AbortSignal) => Promise<unknown> | undefined;

/** Places the Library-owned exact revision reader without giving it the editor's session or worker. */
export class RevisionHandoff {
  #attempt: Attempt | undefined;
  #element: HTMLElement | undefined;
  #failed = false;
  #finished = false;
  #opening: AbortController | undefined;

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
    if (!this.#opening) return;
    this.#opening.abort();
    this.#opening = undefined;
    this.#finished = false;
  }

  async start(runtime: BrowserRuntime, open: OpenRevision, current?: { saved: SavedRevision | undefined }) {
    const selection = this.selection;
    const session = runtime.session;
    if (!selection || !session || this.#finished || this.#attempt) return;
    if (current) {
      if (sameRevision(selection, current.saved)) this.finish();
      return;
    }
    const attempt = { runtime, session };
    this.#attempt = attempt;
    await this.#place(attempt, selection, open);
  }

  #active(attempt: Attempt) {
    return this.#attempt === attempt && this.host.isConnected && attempt.runtime.session === attempt.session;
  }

  async #place(attempt: Attempt, selection: RevisionSelection, open: OpenRevision) {
    const { runtime } = attempt;
    try {
      const element = await runtime.place("projects", "projects-open-revision");
      if (!this.#active(attempt)) return;
      element.addEventListener("projects-file-chosen", (event) => this.#chosen(attempt, selection, event, open));
      this.#element = Object.assign(element, { runtime, selection, choice: libraryEditorChoices[this.editor] });
    } catch {
      if (this.#active(attempt)) this.#failed = true;
    }
    if (this.#active(attempt)) this.host.requestUpdate();
  }

  #chosen(attempt: Attempt, selection: RevisionSelection, event: Event, open: OpenRevision) {
    if (!this.#active(attempt) || event.target !== this.#element || !(event instanceof CustomEvent)) return;
    const saved: SavedRevision | undefined = event.detail;
    if (!saved || !sameRevision(selection, saved)) return;
    this.finish();
    const opening = new AbortController();
    this.#opening = opening;
    void this.#open(opening, saved, open);
  }

  async #open(opening: AbortController, saved: SavedRevision, open: OpenRevision) {
    try {
      await open(saved, opening.signal);
    } finally {
      if (this.#opening === opening) this.#opening = undefined;
    }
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
