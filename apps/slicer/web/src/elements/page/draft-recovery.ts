import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, type LitElement, nothing, render } from "lit";
import { DRAFT_TTL, type DraftAccess, type DraftInfo, personalDraftAccess } from "../../drafts/draft";
import { DraftStore } from "../../drafts/indexed-drafts";
import { draftKeeper, keepDraft } from "../../drafts/keep-draft";
import { draftRevision, restoreDraft } from "../../drafts/restore-draft";
import { libraryEditing } from "../../open/library-editing";
import type { ModelReader } from "../../open/model-reader";
import type { OpenModel } from "../../open/open-model";
import "./save-library.css";

const time = (value: number) => new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(value);
const date = (value: number) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(value);

const notices = {
  kept: "Draft kept in this browser",
  writing: "Keeping draft in this browser…",
  temporary: "Changes are only in this tab",
  full: "Not enough browser storage to keep these changes. Save to Library before leaving.",
  unavailable: "This browser couldn’t keep the draft. Save to Library before leaving.",
};

/** The page owns the prompt. The open work owns the autosave, even away from the page. */
export class DraftRecovery {
  readonly #store = new DraftStore();
  readonly #dialog: HTMLDialogElement;
  #attempt: AbortController | undefined;
  #offered: AbortSignal | undefined;
  #notice: string | undefined;

  constructor(private readonly host: LitElement) {
    this.#dialog = host.ownerDocument.createElement("dialog");
    this.#dialog.className = "slicer-page-draft-dialog";
    this.#dialog.setAttribute("aria-labelledby", "slicer-draft-question");
    this.#dialog.setAttribute("aria-describedby", "slicer-draft-detail");
    this.#dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      this.#close();
    });
  }

  sync(runtime: BrowserRuntime, reader: ModelReader | undefined, offer: boolean) {
    if (!reader) return;
    const current = reader.current;
    const target = this.host.ownerDocument.defaultView;
    if (current && target) keepDraft(runtime, current, this.#store, target);
    this.host.requestUpdate();
    if (current || !offer) return;
    const access = personalDraftAccess(runtime);
    if (access && this.#offered !== access.signal) {
      this.#offered = access.signal;
      void this.#find(access, reader);
    }
  }

  clear() {
    this.#close();
    this.#offered = undefined;
    this.#notice = undefined;
  }

  notice(model: OpenModel | undefined) {
    const status = model && draftKeeper(model)?.status;
    const notice = status ? notices[status] : this.#notice;
    return notice ? html`<p class="slicer-page-draft-status" role="status">${notice}</p>` : nothing;
  }

  leave(model: OpenModel | undefined, close: () => void) {
    if (!model?.history.discard || draftKeeper(model)?.canLeave) return close();
    this.#ask(
      "Leave without keeping your changes?",
      undefined,
      "The latest changes aren’t saved in this browser. If you leave now, those changes will be lost.",
      "Leave without keeping",
      close,
      "Keep editing",
      false,
    );
  }

  async #find(access: DraftAccess, reader: ModelReader) {
    this.#close();
    const attempt = new AbortController();
    this.#attempt = attempt;
    const { signal } = attempt;
    const valid = () => !signal.aborted && access.current() && !reader.current;
    access.signal.addEventListener("abort", () => this.clear(), { signal, once: true });
    try {
      const found = await this.#store.list(access);
      const authorized = await Promise.all(
        found.map(async (row) => {
          if (!row.base) return row;
          const result = await draftRevision(access, row.base, signal);
          return result && { ...row, name: result.exact.fileName, base: result.exact };
        }),
      );
      const rows = authorized.filter((row) => row !== undefined);
      const [draft] = rows;
      if (valid() && draft) this.#offer(access, reader, rows, draft, valid);
    } catch {
      if (valid()) this.#failed("Couldn’t check for drafts in this browser.");
    }
  }

  #offer(access: DraftAccess, reader: ModelReader, rows: readonly DraftInfo[], draft: DraftInfo, valid: () => boolean) {
    const choose = (event: Event) => {
      const target = event.target;
      if (!valid() || !(target instanceof HTMLSelectElement)) return;
      const selected = rows.find(({ id }) => id === target.value);
      if (selected) this.#offer(access, reader, rows, selected, valid);
    };
    const about = html`
      ${
        rows.length > 1
          ? html`<label>Draft <select @change=${choose}>${rows.map(
              ({ id, name }) => html`
        <option .value=${id} ?selected=${draft.id === id}>${name}</option>`,
            )}</select></label>`
          : nothing
      }
      <p><bdi>${draft.name}</bdi> · ${draft.base ? `Revision ${draft.base.revision} · Whole file` : "This device"} · Edited at ${time(draft.editedAt)}</p>`;
    const detail = `Only in this browser. Expires ${date(draft.editedAt + DRAFT_TTL)}, 24 hours after your last change. Not now keeps the copy until then. Nothing is uploaded until you save to Library.`;
    this.#ask(
      "Resume your changes?",
      about,
      detail,
      "Resume editing",
      () => {
        void this.#resume(access, reader, draft);
      },
      "Not now",
      true,
    );
  }

  async #resume(access: DraftAccess, reader: ModelReader, reviewed: DraftInfo) {
    const attempt = new AbortController();
    this.#attempt = attempt;
    const valid = () => !attempt.signal.aborted && access.current() && !reader.current && this.host.isConnected;
    access.signal.addEventListener("abort", this.#close, { signal: attempt.signal, once: true });
    this.#show(html`
      <h2 class="slicer-page-library-title" id="slicer-draft-question">Opening draft…</h2>
      <p class="slicer-page-note" id="slicer-draft-detail">Restoring your changes.</p>
      <button type="button" data-action="secondary" @click=${this.#close} autofocus>Cancel</button>`);
    try {
      const draft = await this.#store.read(access, reviewed.id);
      if (!valid()) return;
      if (draft?.info.stamp !== reviewed.stamp) return this.#failed("That draft expired or changed in another tab.");
      const restored = await restoreDraft(access, draft, attempt.signal);
      if (!valid()) return;
      await this.#apply(access, reader, reviewed, restored);
    } catch {
      if (valid()) this.#failed("Couldn’t reopen this draft. The copy was not discarded.");
    }
  }

  async #apply(
    access: DraftAccess,
    reader: ModelReader,
    reviewed: DraftInfo,
    restored: Awaited<ReturnType<typeof restoreDraft>>,
  ) {
    if (restored.status === "base-changed")
      return this.#failed("A newer Library revision exists. This draft was kept, but wasn’t applied to that revision.");
    if (restored.status !== "ready")
      return this.#failed("Couldn’t reopen every source for this draft. The copy was not discarded.");
    this.#close();
    const model = reader.reopen(restored.token);
    draftKeeper(model)?.adopt(reviewed);
    await model.opened;
    if (!access.current() || reader.current !== model || libraryEditing(model)?.state !== "locked") return;
    if (!model.ready && restored.current) reader.openLibrary(access.runtime, restored.current, true);
    this.#failed("The Library file is held by another editor. Your draft was kept in this browser.");
  }

  #failed(notice: string) {
    this.#close();
    this.#notice = notice;
    this.host.requestUpdate();
  }

  #ask(
    title: string,
    about: ReturnType<typeof html> | undefined,
    detail: string,
    action: string,
    go: () => void,
    cancel: string,
    focusAction: boolean,
  ) {
    this.#show(html`
      <h2 class="slicer-page-library-title" id="slicer-draft-question">${title}</h2>
      ${about}
      <p class="slicer-page-note" id="slicer-draft-detail">${detail}</p>
      <div class="slicer-page-library-actions">
        <button type="button" data-action=${focusAction ? "primary" : "secondary"} ?autofocus=${focusAction}
          @click=${() => {
            this.#close();
            go();
          }}>${action}</button>
        <button type="button" data-action=${focusAction ? "secondary" : "primary"} ?autofocus=${!focusAction}
          @click=${this.#close}>${cancel}</button>
      </div>`);
  }

  #show(body: ReturnType<typeof html>) {
    render(body, this.#dialog);
    if (!this.#dialog.open) {
      this.host.append(this.#dialog);
      this.#dialog.showModal();
    }
  }

  #close = () => {
    this.#attempt?.abort();
    this.#attempt = undefined;
    if (this.#dialog.open) this.#dialog.close();
    this.#dialog.remove();
  };
}
