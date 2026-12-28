import { type BrowserRuntime, type ReadValue, ResourceController, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, type PropertyValues, type TemplateResult } from "lit";
import { filesResource, type ProjectHistory } from "../../project-files/file-api";
import { newestRevisions, type SavedFile } from "../../project-files/saved-file";
import { type Library, LibraryReadError, libraryResource, type Project } from "../../screen/library";
import { signInHref } from "../../screen/navigation";
import { projectsIngress } from "../../screen/owner";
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
    if (changed.has("project") || changed.has("extension")) {
      this.querySelector<HTMLElement>(this.project ? "h3" : "h2")?.focus();
    }
  }

  #search = ({ currentTarget: input }: Event) => {
    if (input instanceof HTMLInputElement) this.filter = input.value;
  };

  #clear = () => {
    this.filter = "";
    this.querySelector("input")?.focus();
  };

  #cancel = () => this.dispatchEvent(new CustomEvent("projects-choose-cancel", { bubbles: true }));

  #chosen(detail: SavedFile) {
    this.dispatchEvent(new CustomEvent("projects-file-chosen", { bubbles: true, detail }));
  }

  /** What to show in place of a list that is not there. */
  #missing(value: ReadValue<unknown> | undefined, what: string, retry: () => void): Contents {
    if (!value || value.status === "loading") return { body: note("Loading…") };
    if (isSignedOut(value)) {
      return {
        body: note("Sign in to open files from Library.", "alert"),
        ...(!projectsIngress(this.ownerDocument) && {
          action: html`<a class="projects-choose-file-link" href=${signInHref(this.ownerDocument)}>Sign in</a>`,
        }),
      };
    }
    return { body: note(`Could not load ${what}.`, "alert"), action: action("Try again", retry) };
  }

  #projects(): Contents {
    const { value } = this.#library;
    if (value?.status !== "ready") return this.#missing(value, "the project list", () => this.#library.retry());
    const { projects } = value.data;
    if (!projects.length) return { body: note(`No projects in Library contain a ${this.noun} yet.`) };
    const wanted = this.filter.trim();
    const found = projects.filter(({ title }) => title.toLowerCase().includes(wanted.toLowerCase()));
    const list = found.length
      ? rows(found.map((project) => ({ name: project.title, choose: () => this.#open(project) })))
      : note(`No projects match “${wanted}”.`);
    return {
      body: html`
        <input class="projects-choose-file-input" type="search" aria-label="Search projects"
          placeholder="Search projects" .value=${this.filter} @input=${this.#search} />
        ${list}`,
      ...(!found.length && { action: action("Clear search", this.#clear) }),
    };
  }

  #open(project: Project | undefined) {
    this.project = project;
  }

  #savedFiles(project: Project): Contents {
    const { value } = this.#files;
    if (value?.status !== "ready") return this.#missing(value, "this project’s files", () => this.#files.retry());
    const files = newestRevisions(project, value.data, this.extension);
    if (!files.length) return { body: note(`This project no longer contains a ${this.noun}.`) };
    const list = files.map(({ savedAt, ...file }) => ({
      name: file.fileName,
      detail: `Revision ${file.revision} · Saved ${savedDay.format(new Date(savedAt))}`,
      choose: () => this.#chosen(file),
    }));
    return { body: rows(list) };
  }

  protected override render() {
    const { project } = this;
    const { body, action: next } = project ? this.#savedFiles(project) : this.#projects();
    return html`
      <h2 class="projects-choose-file-title" tabindex="-1">Open from Library</h2>
      ${
        project
          ? html`<div class="projects-choose-file-project">
            ${action("Back", () => this.#open(undefined))}
            <h3 class="projects-choose-file-name" tabindex="-1">${project.title}</h3>
          </div>`
          : nothing
      }
      ${body}
      <div class="projects-choose-file-actions">${next ?? nothing} ${action("Cancel", this.#cancel)}</div>`;
  }
}

/** One step of the choice, and what else can be done about it besides Cancel. */
interface Contents {
  readonly body: TemplateResult;
  readonly action?: TemplateResult;
}

const note = (text: string, role: "status" | "alert" = "status") =>
  html`<p class="projects-choose-file-note" role=${role}>${text}</p>`;

const action = (label: string, act: () => void) =>
  html`<button type="button" data-action="secondary" @click=${act}>${label}</button>`;

interface Row {
  readonly name: string;
  readonly detail?: string;
  readonly choose: () => void;
}

function rows(list: readonly Row[]) {
  return html`<ul class="projects-choose-file-list">${list.map(
    ({ name, detail, choose }) => html`<li>
      <button type="button" class="projects-choose-file-row" @click=${choose}>
        <span class="projects-choose-file-label">
          <span>${name}</span>
          ${detail ? html`<span class="projects-choose-file-detail">${detail}</span>` : nothing}
        </span>
      </button>
    </li>`,
  )}</ul>`;
}

function isSignedOut(value: ReadValue<unknown>) {
  if (value.status === "signed-out") return true;
  return value.status === "failed" && value.error instanceof LibraryReadError && value.error.status === 401;
}

export { ProjectsChooseFile as element };
