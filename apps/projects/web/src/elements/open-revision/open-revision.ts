import { type ChooseFiles, type RevisionSelection, type SavedRevision, sameRevision } from "@prism3d/shared/library";
import { type BrowserRuntime, type Resource, ResourceController } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, type PropertyValues } from "lit";
import { filesResource } from "../../project-files/file-api";
import { matchesChoice, savedRevision } from "../../project-files/saved-file";
import { newId } from "../../screen/id";
import { isNonEmptyString, LibraryReadError, projectResource } from "../../screen/library";
import { projectsOwner } from "../../screen/owner";
import "./open-revision.css";

function exactRevision(
  { projectId, fileId, revisionId }: RevisionSelection,
  choice: ChooseFiles,
): Resource<SavedRevision | null> {
  const project = projectResource(projectId);
  return {
    owner: projectsOwner,
    key: [...project.key, "open-revision", newId()],
    oneVisit: true,
    reportRefreshing: true,
    async read(context) {
      // Verify both answers in the same runtime lifetime, without either catalog cache.
      const record = await project.read(context);
      if (record.id !== projectId) return null;
      if (!isNonEmptyString(record.title)) throw new Error("Invalid project title.");
      const history = await filesResource(projectId).read(context);
      const file = history.files.find(({ id }) => id === fileId);
      const revision = file?.revisions.find(({ id }) => id === revisionId);
      return file && revision && matchesChoice(revision, choice) ? savedRevision(record, file, revision) : null;
    },
  };
}

function unavailable(error: Error) {
  return error instanceof LibraryReadError && [401, 403, 404, 410].includes(error.status);
}

/** Opens only the exact route selection. The consumer removes this element after the handoff. */
export class ProjectsOpenRevision extends LitElement {
  static override properties = {
    runtime: { attribute: false },
    selection: { attribute: false },
    choice: { attribute: false },
  };

  declare runtime: BrowserRuntime | undefined;
  declare selection: RevisionSelection | undefined;
  declare choice: ChooseFiles | undefined;

  readonly #revision = new ResourceController<SavedRevision | null>(this);
  #needsRead = true;
  #chosen = false;

  protected override createRenderRoot() {
    return this;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#revision.use(undefined, undefined);
    this.#needsRead = true;
  }

  protected override willUpdate(changed: PropertyValues<this>) {
    if (!this.isConnected) return;
    if (this.#needsRead || this.#selectionChanged(changed) || changed.has("runtime") || changed.has("choice"))
      this.#read();
  }

  #selectionChanged(changed: PropertyValues<this>) {
    if (!changed.has("selection")) return false;
    const previous = changed.get("selection");
    return previous !== this.selection && (!previous || !sameRevision(previous, this.selection));
  }

  #read() {
    const { runtime, selection, choice } = this;
    this.#chosen = false;
    this.#revision.use(runtime, runtime && selection && choice ? exactRevision(selection, choice) : undefined);
    this.#needsRead = false;
  }

  protected override updated() {
    const { value } = this.#revision;
    if (!this.isConnected || this.#chosen || value?.status !== "ready" || value.refreshing || !value.data) return;
    this.#chosen = true;
    this.dispatchEvent(new CustomEvent("projects-file-chosen", { bubbles: true, detail: value.data }));
  }

  protected override render() {
    const { value } = this.#revision;
    if (!value || value.status === "loading" || (value.status === "ready" && value.refreshing)) {
      return html`<p role="status">Opening saved ${this.choice?.noun ?? "file"}…</p>`;
    }
    if (value.status === "ready" && value.data) return nothing;
    if (value.status === "failed" && !unavailable(value.error)) {
      return html`<p role="alert" data-error="load_failed">Could not load the saved revision.</p>
        <button type="button" data-action="secondary" @click=${() => this.#revision.retry()}>Try again</button>`;
    }
    return html`<p role="alert" data-error="unavailable">This saved revision is unavailable or you do not have access.</p>`;
  }
}

export { ProjectsOpenRevision as element };
