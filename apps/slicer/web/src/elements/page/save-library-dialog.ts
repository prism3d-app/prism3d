import type { SavedRevision } from "@prism3d/shared/library";
import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, render } from "lit";
import { canEditLibrary, libraryEditing } from "../../open/library-editing";
import {
  currentLibraryRevision,
  type LibrarySaveReview,
  prepareLibrarySave,
  type ReadyLibrarySave,
} from "../../open/library-save";
import type { OpenModel } from "../../open/open-model";
import { type LibrarySavePublication, placeLibrarySave, type SaveForm, type SaveTag } from "./library-save-publication";
import {
  hasTransfer,
  lossLabel,
  newFileFields,
  omissions,
  plateCountLabel,
  type TransferReview,
} from "./save-library-views";
import "./save-library.css";

type State =
  | { readonly kind: "preparing" | "saving" }
  | { readonly kind: "review"; readonly review: LibrarySaveReview }
  | { readonly kind: "blocked"; readonly locked: boolean }
  | { readonly kind: "form"; readonly form: SaveForm };

interface Run {
  readonly model: OpenModel;
  readonly runtime: BrowserRuntime;
  readonly opener: HTMLElement;
  readonly cancel: AbortController;
  state: State;
}

const title = "Save a new revision?";

/** The review belongs to Slicer. The published Projects form owns upload, branch confirmation and retries. */
export class LibraryRevisionDialog {
  readonly #dialog: HTMLDialogElement;
  #run: Run | undefined;

  constructor(private readonly host: HTMLElement) {
    this.#dialog = host.ownerDocument.createElement("dialog");
    this.#dialog.className = "slicer-page-library-save";
    this.#dialog.setAttribute("aria-label", title);
    this.#dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      this.#cancel();
    });
  }

  action(runtime: BrowserRuntime, model: OpenModel | undefined) {
    if (model?.shown.status !== "ready" || !runtime.apiBase("projects")) return nothing;
    const saved = currentLibraryRevision(model, runtime);
    const { discard: dirty } = model.history;
    const revision = saved && (saved !== model.library?.saved || model.shown.format === "3mf");
    return html`<span class="slicer-page-save-status" role="status">
        ${dirty ? "Unsaved changes" : saved && saved !== model.library?.saved ? "Saved to Library" : nothing}
      </span>
      <button type="button" data-action="secondary" aria-haspopup="dialog" ?disabled=${!canEditLibrary(model) || (revision && !dirty)}
        @click=${({ currentTarget }: Event) => {
          if (currentTarget instanceof HTMLElement) void this.#open(runtime, model, currentTarget);
        }}>${revision ? "Save revision" : "Save 3MF…"}</button>`;
  }

  async #open(runtime: BrowserRuntime, model: OpenModel, opener: HTMLElement) {
    if (this.#run) return;
    const run: Run = { model, runtime, opener, cancel: new AbortController(), state: { kind: "preparing" } };
    this.#run = run;
    this.#render();
    this.host.append(this.#dialog);
    this.#dialog.showModal();
    const review = await prepareLibrarySave(model, runtime, run.cancel.signal);
    if (hasTransfer(review) && review.transfer.destination.kind === "choose-project") return this.#device(run, review);
    this.#show(run, { kind: "review", review });
  }

  close() {
    const run = this.#run;
    this.#run = undefined;
    if (run?.state.kind === "form") run.state.form.cancel();
    else run?.cancel.abort();
    this.#dialog.close();
    this.#dialog.remove();
    if (run?.opener.isConnected) run.opener.focus();
  }

  #cancel = () => {
    const state = this.#run?.state;
    if (state?.kind === "form") state.form.cancel();
    else if (state?.kind !== "saving") this.close();
  };

  #show(run: Run, state: State) {
    if (this.#run !== run) return;
    run.state = state;
    this.#render();
    this.#dialog.querySelector<HTMLElement>("[autofocus]")?.focus();
  }

  async #confirm(run: Run, review: LibrarySaveReview) {
    if (this.#run !== run || run.state.kind !== "review") return;
    this.#show(run, { kind: "saving" });
    const ready = review.status === "review" ? await review.confirm?.(run.cancel.signal) : review;
    if (ready?.status !== "ready" || ready.transfer.destination.kind === "choose-project")
      return this.#show(run, { kind: "blocked", locked: false });
    await this.#revision(run, ready, ready.transfer.destination.from);
  }

  async #device(run: Run, review: TransferReview) {
    const publication = await this.#place(run, "projects-save-file");
    if (!publication) return;
    const { form } = publication;
    const { fileName, plateCount, originalName, credit } = review.transfer;
    this.#dialog.setAttribute("aria-label", "Save to Library");
    Object.assign(form, newFileFields(fileName, plateCount), {
      deviceCopy: {
        originalName,
        ...(credit && { credit }),
        omitted: review.losses.map(lossLabel),
        blocked: review.status === "review" && !review.confirm,
      },
    });
    this.#bind(run, publication, async () => {
      const result = review.status === "ready" ? review : await review.confirm?.(run.cancel.signal);
      return result?.status === "ready" ? result : undefined;
    });
    this.#show(run, { kind: "form", form });
  }

  async #place(run: Run, tag: SaveTag) {
    if (this.#run !== run) return;
    const publication = await placeLibrarySave(run.runtime, run.model, tag);
    if (this.#run !== run) return;
    if (!publication) this.#show(run, { kind: "blocked", locked: false });
    return publication;
  }

  async #revision(run: Run, ready: ReadyLibrarySave, from: SavedRevision) {
    const revision = ready.transfer.destination.kind === "revision";
    const publication = await this.#place(run, revision ? "projects-save-revision" : "projects-save-file");
    if (!publication) return;
    const { form } = publication;
    const edit = libraryEditing(run.model);
    const session = await edit?.confirm();
    if (this.#run !== run) return;
    if (!session) return this.#show(run, { kind: "blocked", locked: edit?.state === "locked" });
    const { fileName, plateCount } = ready.transfer;
    const fields = revision
      ? { from, lockSession: session }
      : { ...newFileFields(fileName, plateCount), derivedFrom: from };
    Object.assign(form, fields);
    let confirmed: string | undefined = session;
    this.#bind(run, publication, async () => {
      const renewed = confirmed ?? (await edit?.confirm());
      confirmed = undefined;
      if (!renewed) return;
      if (revision) Object.assign(form, { lockSession: renewed });
      return ready;
    });
    this.#show(run, { kind: "form", form });
    if (form instanceof LitElement) await form.updateComplete;
    if (!run.cancel.signal.aborted) void form.save();
  }

  #bind(run: Run, publication: LibrarySavePublication, approve: () => Promise<ReadyLibrarySave | undefined>) {
    publication.use(run.runtime, approve, () => {
      run.cancel.abort();
      if (this.#run === run) {
        run.state = { kind: "saving" };
        this.close();
      }
    });
  }

  #review(run: Run, review: LibrarySaveReview) {
    if (!hasTransfer(review)) return blocked(false, this.#cancel);
    const { transfer, losses } = review;
    if (transfer.destination.kind === "choose-project") return blocked(false, this.#cancel);
    const { from } = transfer.destination;
    const revision = transfer.destination.kind === "revision";
    const removable = review.status === "ready" || !!review.confirm;
    return html`<h2 class="slicer-page-library-title">${revision ? title : "Save as a new 3MF?"}</h2>
      <p><bdi>${from.fileName}</bdi> · Revision ${from.revision}<br>
        ${from.projectTitle} · Whole file · ${plateCountLabel(transfer.plateCount)}</p>
      ${revision ? nothing : html`<p>New file: <bdi>${transfer.fileName}</bdi></p>`}
      ${omissions(losses, removable)}
      <p class="slicer-page-caption">The original stays unchanged. ${revision ? "The new revision" : "The new 3MF"} keeps the source revision and its credit.</p>
      ${transfer.credit ? html`<p class="slicer-page-caption">${transfer.credit}</p>` : nothing}
      <div class="slicer-page-library-actions">
        ${removable ? html`<button type="button" data-action="primary" @click=${() => void this.#confirm(run, review)}>${revision ? "Save revision" : "Save as 3MF"}</button>` : nothing}
        <button type="button" data-action="secondary" autofocus @click=${this.#cancel}>Cancel</button>
      </div>`;
  }

  #render() {
    const run = this.#run;
    if (!run) return;
    const { state } = run;
    switch (state.kind) {
      case "review":
        return render(this.#review(run, state.review), this.#dialog);
      case "blocked":
        return render(blocked(state.locked, this.#cancel), this.#dialog);
      case "form":
        return render(state.form, this.#dialog);
      case "preparing":
        return render(
          html`<h2 class="slicer-page-library-title">${title}</h2><p role="status">Preparing all plates…</p>
        <button type="button" data-action="secondary" @click=${this.#cancel}>Cancel</button>`,
          this.#dialog,
        );
      case "saving":
        return render(
          html`<h2 class="slicer-page-library-title">Saving revision…</h2><p role="status">Writing a new revision to Library.</p>`,
          this.#dialog,
        );
    }
  }
}

function blocked(locked: boolean, close: () => void) {
  return html`<h2 class="slicer-page-library-title">Could not save</h2><p role="alert">
    ${locked ? "Read only · Someone else is editing this file." : "The reviewed file could not be saved. Your edits are still here."}
    </p><button type="button" data-action="secondary" autofocus @click=${close}>Keep editing</button>`;
}
