import type { SavedRevision } from "@prism3d/shared/library";
import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, render } from "lit";
import type { WriteLoss } from "../../open/editable-audit";
import { takeSaveLease } from "../../open/library-lease";
import {
  currentLibraryRevision,
  type LibrarySaveReview,
  prepareLibrarySave,
  type ReadyLibrarySave,
} from "../../open/library-save";
import type { OpenModel } from "../../open/open-model";
import "./save-library.css";

type RevisionForm = HTMLElement & { save(): Promise<void>; cancel(): void };
type Receipt = SavedRevision & { readonly file: Blob };
type State =
  | { readonly kind: "preparing" | "saving" }
  | { readonly kind: "review"; readonly review: LibrarySaveReview }
  | { readonly kind: "blocked"; readonly locked: boolean }
  | { readonly kind: "form"; readonly form: RevisionForm };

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
    if (model?.shown.status !== "ready" || model.shown.format !== "3mf" || !runtime.apiBase("projects")) return nothing;
    const saved = currentLibraryRevision(model, runtime);
    if (!saved) return nothing;
    const { discard: dirty } = model.history;
    return html`<span class="slicer-page-save-status" role="status">
        ${dirty ? "Unsaved changes" : saved !== model.library?.saved ? "Saved to Library" : nothing}
      </span>
      <button type="button" data-action="secondary" aria-haspopup="dialog" ?disabled=${!dirty}
        @click=${({ currentTarget }: Event) => {
          if (currentTarget instanceof HTMLElement) void this.#open(runtime, model, currentTarget);
        }}>Save revision</button>`;
  }

  async #open(runtime: BrowserRuntime, model: OpenModel, opener: HTMLElement) {
    if (this.#run) return;
    const run: Run = { model, runtime, opener, cancel: new AbortController(), state: { kind: "preparing" } };
    this.#run = run;
    this.#render();
    this.host.append(this.#dialog);
    this.#dialog.showModal();
    const review = await prepareLibrarySave(model, runtime, run.cancel.signal);
    this.#show(run, { kind: "review", review });
  }

  close() {
    const run = this.#run;
    if (run?.state.kind !== "form") run?.cancel.abort();
    this.#run = undefined;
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
    if (ready?.status !== "ready" || ready.transfer.destination.kind !== "revision")
      return this.#show(run, { kind: "blocked", locked: false });
    await this.#revision(run, ready, ready.transfer.destination.from);
  }

  async #revision(run: Run, ready: ReadyLibrarySave, from: SavedRevision) {
    if (this.#run !== run) return;
    const form = await run.runtime.place("projects", "projects-save-revision").catch(() => undefined);
    if (this.#run !== run) return;
    if (!form) return this.#show(run, { kind: "blocked", locked: false });
    const lease = await takeSaveLease(run.runtime, from, run.model.signal);
    if (lease.status !== "held") return this.#show(run, { kind: "blocked", locked: lease.status === "locked" });
    if (this.#run !== run) return lease.release();
    await this.#send(run, ready, form as RevisionForm, from, lease);
  }

  async #send(
    run: Run,
    ready: ReadyLibrarySave,
    form: RevisionForm,
    from: SavedRevision,
    lease: { readonly id: string; release(): void },
  ) {
    const finish = () => {
      lease.release();
      run.cancel.abort();
      if (this.#run === run) this.close();
    };
    form.addEventListener("projects-save-cancel", finish, { once: true });
    form.addEventListener(
      "projects-file-saved",
      (event) => {
        const { file, ...saved } = (event as CustomEvent<Receipt>).detail;
        ready.accept(saved, file);
        finish();
      },
      { once: true },
    );
    Object.assign(form, { runtime: run.runtime, from, lockSession: lease.id, give: ready.give });
    this.#show(run, { kind: "form", form });
    if (form instanceof LitElement) await form.updateComplete;
    if (!run.cancel.signal.aborted) void form.save();
  }

  #review(run: Run, review: LibrarySaveReview) {
    if (review.status !== "review" && review.status !== "ready") return blocked(false, this.#cancel);
    const { transfer, losses } = review;
    if (transfer.destination.kind !== "revision") return blocked(false, this.#cancel);
    const { from } = transfer.destination;
    const removable = review.status === "ready" || !!review.confirm;
    return html`<h2 class="slicer-page-library-title">${title}</h2>
      <p><bdi>${from.fileName}</bdi> · Revision ${from.revision}<br>
        ${from.projectTitle} · Whole file · ${transfer.plateCount} ${transfer.plateCount === 1 ? "plate" : "plates"}</p>
      ${omissions(losses, removable)}
      <p class="slicer-page-caption">The original stays unchanged. The new revision keeps the source revision and its credit.</p>
      <div class="slicer-page-library-actions">
        ${removable ? html`<button type="button" data-action="primary" @click=${() => void this.#confirm(run, review)}>Save revision</button>` : nothing}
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

function omissions(losses: readonly WriteLoss[], removable: boolean) {
  if (!losses.length) return nothing;
  return html`<div><p>${removable ? "Not supported, so removed from the saved copy:" : "This copy cannot be saved:"}</p>
    <ul>
      ${losses.map(({ source, path, detail }) => html`<li>${source}${path ? ` · ${path}` : ""}: ${detail}</li>`)}
    </ul>
  </div>`;
}
