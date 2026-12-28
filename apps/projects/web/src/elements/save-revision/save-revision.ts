import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, type PropertyValues, type TemplateResult } from "lit";
import { type NewRevision, type RevisionOutcome, saveRevision, type Try } from "../../intake/save-revision";
import type { SavedFile } from "../../project-files/saved-file";
import { newId } from "../../screen/id";
import "./save-revision.css";

type Step = "saving" | "branch" | "failed";

/**
 * Saves a changed file as the next revision of the one it was made from, and asks only before that starts a branch. The
 * page gives the file, places this in a dialog and calls `save`. It keeps this for as long as the same file is open, so
 * that a try whose answer never came is found again. `noun` is what that page calls the file, such as “design”.
 */
export class ProjectsSaveRevision extends LitElement {
  static override properties = {
    runtime: { attribute: false },
    give: { attribute: false },
    from: { attribute: false },
    lockSession: { attribute: false },
    noun: {},
    step: { state: true },
  };

  declare runtime: BrowserRuntime | undefined;
  /** The file as the page has it now, or undefined when the page cannot make one. */
  declare give: (() => Promise<Blob | undefined>) | undefined;
  declare from: SavedFile | undefined;
  /** The session that holds the file while the page edits it. */
  declare lockSession: string | undefined;
  declare noun: string;
  declare step: Step;
  #isSaving = false;
  #message: string | undefined;
  #unanswered: (Try & { readonly given: Blob }) | undefined;

  constructor() {
    super();
    this.noun = "file";
    this.step = "saving";
  }

  protected override createRenderRoot() {
    return this;
  }

  /** What was pressed is gone, so the focus goes to what took its place. */
  protected override updated(changed: PropertyValues<this>) {
    if (changed.has("step")) this.querySelector<HTMLElement>("[autofocus], [data-focus]")?.focus();
  }

  /** Nothing stops a save on its way. */
  cancel = () => {
    if (!this.#isSaving) this.dispatchEvent(new CustomEvent("projects-save-cancel", { bubbles: true }));
  };

  save = () => this.#save(false);

  async #save(mayBranch: boolean) {
    const { from } = this;
    if (!from || this.#isSaving) return;
    this.#isSaving = true;
    this.step = "saving";
    const given = await this.give?.();
    const outcome = given && (await this.#send(given, from, mayBranch));
    this.#isSaving = false;
    if (!outcome) return this.#fail(`This ${this.noun} is too large to save, or it couldn’t be read.`);
    if (outcome.status === "failed") return this.#fail(outcome.message);
    if (outcome.status === "saved") return this.#tell(outcome.saved, outcome.given);
    this.step = "branch";
  }

  #fail(message: string | undefined) {
    this.#message = message;
    this.step = "failed";
  }

  #tell(saved: SavedFile, file: Blob) {
    const detail = { ...saved, file };
    this.dispatchEvent(new CustomEvent("projects-file-saved", { bubbles: true, detail }));
  }

  async #send(given: Blob, from: SavedFile, mayBranch: boolean) {
    const next: Try = { id: newId(), file: new File([given], from.fileName) };
    const earlier = this.#unanswered;
    const outcome = await this.#mutate({ from, next, earlier, mayBranch, lockSession: this.lockSession });
    const isEarlier = (file: File) => file === earlier?.file;
    if (outcome.status === "saved") {
      this.#unanswered = undefined;
      return { ...outcome, given: isEarlier(outcome.file) && earlier ? earlier.given : given };
    }
    if (outcome.status === "failed") {
      const { unanswered } = outcome;
      this.#unanswered = unanswered && (isEarlier(unanswered.file) ? earlier : { ...unanswered, given });
    }
    return outcome;
  }

  async #mutate(save: NewRevision): Promise<RevisionOutcome> {
    const runtime = this.runtime ?? runtimeFor(this.ownerDocument);
    try {
      return await runtime.mutate(saveRevision, { project: save.from.projectId, save });
    } catch {
      // Access changed on the way, so the answer was thrown away.
      return { status: "failed", unanswered: save.earlier ?? save.next };
    }
  }

  #saving(from: SavedFile) {
    return html`
      <h2 class="projects-save-revision-title" tabindex="-1" data-focus>Saving revision…</h2>
      <p class="projects-save-revision-about">${from.fileName} · From revision ${from.revision}</p>
      <p class="projects-save-revision-note" role="status">Writing a new revision to ${from.projectTitle}.</p>
      ${actions(html`<button type="button" data-action="primary" disabled>Saving…</button>`)}`;
  }

  #branch(from: SavedFile) {
    return html`
      <h2 class="projects-save-revision-title">Start a new branch?</h2>
      <p class="projects-save-revision-about">${from.fileName} · ${from.projectTitle}</p>
      <p class="projects-save-revision-note">
        Revision ${from.revision} already has a newer revision. Saving starts a new branch. Both are kept.
      </p>
      ${actions(
        primary("Save branch", () => void this.#save(true)),
        this.#back("Cancel"),
      )}`;
  }

  #failed(from: SavedFile) {
    const message = this.#message;
    return html`
      <div class="projects-save-revision-failed" role="alert">
        <h2 class="projects-save-revision-title">Could not save</h2>
        <p class="projects-save-revision-about">
          ${message ?? "The connection to Library was interrupted."} Your ${this.noun} still has all your changes.
        </p>
        <p class="projects-save-revision-note">
          ${message ? nothing : "Check the connection and try again."} Revision ${from.revision} has not changed.
        </p>
      </div>
      ${actions(primary("Try again", this.save), this.#back("Keep editing"))}`;
  }

  #back(label: string) {
    return html`<button type="button" data-action="secondary" @click=${this.cancel}>${label}</button>`;
  }

  protected override render() {
    const { from, step } = this;
    if (!from) return nothing;
    if (step === "saving") return this.#saving(from);
    return step === "branch" ? this.#branch(from) : this.#failed(from);
  }
}

const primary = (label: string, act: () => void) =>
  html`<button type="button" data-action="primary" autofocus @click=${act}>${label}</button>`;

const actions = (...buttons: TemplateResult[]) => html`<div class="projects-save-revision-actions">${buttons}</div>`;

export { ProjectsSaveRevision as element };
