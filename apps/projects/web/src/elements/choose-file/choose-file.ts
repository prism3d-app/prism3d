import { type BrowserRuntime, type ReadValue, ResourceController, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, type PropertyValues } from "lit";
import { filesResource, type ProjectHistory } from "../../project-files/file-api";
import { type Library, LibraryReadError, libraryResource, type Project } from "../../screen/library";
import { signInHref } from "../../screen/navigation";
import { newestRevisions, type SavedFile } from "./saved-file";
import "./choose-file.css";

const savedDay = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/**
 * Chooses one saved file of the given type: first its project, then the file. The page that placed it does the rest.
 * `extension` has no dot. `noun` is what that page calls the file, such as “CAD design”.
 */
export class ProjectsChooseFile extends LitElement {
  static override properties = {
    runtime: { attribute: false },
    extension: {},
    noun: {},
    project: { state: true },
    filter: { state: true },
  };

  declare runtime: BrowserRuntime | undefined;
  declare extension: string;
  declare noun: string;
  declare project: Project | undefined;
  declare filter: string;

  readonly #library = new ResourceController<Library>(this);
  readonly #files = new ResourceController<ProjectHistory>(this);

  constructor() {
    super();
    this.noun = "file";
    this.filter = "";
  }

  protected override createRenderRoot() {
    return this;
  }

  protected override willUpdate(changed: PropertyValues<this>) {
    const runtime = this.runtime ?? runtimeFor(this.ownerDocument);
    if (changed.has("extension") || changed.has("runtime")) {
      this.#library.use(runtime, libraryResource(this.extension));
    }
    if (changed.has("project")) this.#files.use(runtime, this.project && filesResource(this.project.id));
  }

  /** What was pressed is gone, so the focus goes to what took its place. */
  protected override updated(changed: PropertyValues<this>) {
    if (changed.has("project") || changed.has("extension")) this.querySelector<HTMLElement>("h2")?.focus();
  }

  #search = ({ currentTarget: input }: Event) => {
    if (input instanceof HTMLInputElement) this.filter = input.value;
  };

  #cancel = () => this.dispatchEvent(new CustomEvent("projects-choose-cancel", { bubbles: true }));

  #chosen(detail: SavedFile) {
    this.dispatchEvent(new CustomEvent("projects-file-chosen", { bubbles: true, detail }));
  }

  /** What to show in place of a list that is not there. */
  #missing(value: ReadValue<unknown> | undefined, retry: () => void) {
    if (!value || value.status === "loading")
      return html`<p class="projects-choose-file-note" role="status">Loading…</p>`;
    if (isSignedOut(value)) {
      return html`
        <p class="projects-choose-file-note" role="alert">Sign in to open files from Library.</p>
        <a class="projects-choose-file-link" href=${signInHref(this.ownerDocument)}>Sign in</a>`;
    }
    return html`
      <p class="projects-choose-file-note" role="alert">Library could not be loaded.</p>
      <button type="button" data-action="secondary" @click=${retry}>Try again</button>`;
  }

  #projects() {
    const { value } = this.#library;
    if (value?.status !== "ready") return this.#missing(value, () => this.#library.retry());
    const { projects } = value.data;
    if (!projects.length) {
      return html`<p class="projects-choose-file-note" role="status">No project in Library has a ${this.noun} yet.</p>`;
    }
    const needle = this.filter.trim().toLowerCase();
    const found = projects.filter(({ title }) => title.toLowerCase().includes(needle));
    return html`
      <label class="projects-choose-file-search">Search projects
        <input class="projects-choose-file-input" type="search" .value=${this.filter} @input=${this.#search} />
      </label>
      ${
        found.length
          ? rows(found.map((project) => ({ name: project.title, choose: () => this.#open(project) })))
          : html`<p class="projects-choose-file-note" role="status">No matching projects.</p>`
      }`;
  }

  #open(project: Project | undefined) {
    this.project = project;
  }

  #savedFiles(project: Project) {
    const { value } = this.#files;
    if (value?.status !== "ready") return this.#missing(value, () => this.#files.retry());
    const files = newestRevisions(project, value.data, this.extension);
    if (!files.length) {
      return html`<p class="projects-choose-file-note" role="status">This project no longer has a ${this.noun}.</p>`;
    }
    return rows(
      files.map(({ savedAt, ...file }) => ({
        name: file.fileName,
        note: `Revision ${file.revision} · ${savedDay.format(new Date(savedAt))}`,
        choose: () => this.#chosen(file),
      })),
    );
  }

  protected override render() {
    const { project } = this;
    return html`
      <h2 class="projects-choose-file-title" tabindex="-1">${project ? project.title : "Open from Library"}</h2>
      ${project ? this.#savedFiles(project) : this.#projects()}
      <div class="projects-choose-file-actions">
        ${
          project
            ? html`<button type="button" data-action="secondary" @click=${() => this.#open(undefined)}>All projects</button>`
            : nothing
        }
        <button type="button" data-action="secondary" @click=${this.#cancel}>Cancel</button>
      </div>`;
  }
}

interface Row {
  readonly name: string;
  readonly note?: string;
  readonly choose: () => void;
}

function rows(list: readonly Row[]) {
  return html`<ul class="projects-choose-file-list">${list.map(
    ({ name, note, choose }) => html`<li>
      <button type="button" class="projects-choose-file-row" @click=${choose}>
        <span>${name}</span>
        ${note ? html`<span class="projects-choose-file-note">${note}</span>` : nothing}
      </button>
    </li>`,
  )}</ul>`;
}

function isSignedOut(value: ReadValue<unknown>) {
  if (value.status === "signed-out") return true;
  return value.status === "failed" && value.error instanceof LibraryReadError && value.error.status === 401;
}

export { ProjectsChooseFile as element };
