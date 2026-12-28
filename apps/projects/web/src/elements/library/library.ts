import { type BrowserRuntime, ResourceController, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, type PropertyValues } from "lit";
import { type Library, LibraryReadError, libraryResource } from "../../screen/library";
import {
  clearLibraryFilters,
  defaultLibraryView,
  type LibraryLayout,
  type LibraryView,
  libraryResults,
} from "../../screen/library-view";
import { DISCOVER, projectLink, type ReturnPoint, restoreReturnFocus, signInHref } from "../../screen/navigation";
import { projectsIngress } from "../../screen/owner";
import { banner, importLink, storageSetup } from "../../screen/ui";
import { LibraryFilterEditor, libraryResultSummary } from "./filters";
import { libraryToolbar, noLibraryMatches, savedProjects } from "./results";
import "./filters.css";
import "./library.css";

class ProjectsLibrary extends LitElement {
  static override properties = {
    runtime: { attribute: false },
    arrived: { type: Boolean },
    point: { attribute: false },
    view: { attribute: false },
  };
  declare runtime: BrowserRuntime | undefined;
  declare arrived: boolean;
  declare point: ReturnPoint | undefined;
  declare view: LibraryView | undefined;

  readonly #library = new ResourceController<Library>(this);
  #bound: BrowserRuntime | undefined;
  #scope: string | undefined;
  #returnFocused = false;
  readonly #failedCovers = new Set<string>();
  readonly #filters = new LibraryFilterEditor(
    this,
    () => this.#choices.filters,
    (filters) => this.#setView({ ...this.#choices, filters }),
  );

  protected override createRenderRoot() {
    return this;
  }

  protected override willUpdate() {
    const runtime = this.runtime ?? runtimeFor(this.ownerDocument);
    if (this.#bound !== runtime) {
      this.#bound = runtime;
      this.#library.use(runtime, libraryResource());
    }
    this.#syncScope();
  }

  #syncScope() {
    const value = this.#library.value;
    const scope = value?.status === "ready" ? value.data.importScope : undefined;
    if (scope === undefined || scope === this.#scope) return;
    if (this.#scope !== undefined) {
      this.view = defaultLibraryView;
      this.point = undefined;
      this.#filters.reset();
      this.#failedCovers.clear();
    }
    this.#scope = scope;
    this.dispatchEvent(new CustomEvent("projects-scope", { detail: scope, bubbles: true }));
  }

  protected override updated(changed: PropertyValues) {
    this.#filters.updated();
    if (changed.has("arrived") && this.arrived && !this.point) this.querySelector<HTMLElement>("h1")?.focus();
    if (this.#returnFocused || !this.point || this.#library.value?.status !== "ready") return;
    this.#returnFocused = true;
    restoreReturnFocus(this, this.point);
  }

  #setView(view: LibraryView) {
    this.view = view;
    this.dispatchEvent(new CustomEvent("projects-library-view", { detail: view, bubbles: true }));
  }

  get #choices() {
    return this.view ?? defaultLibraryView;
  }

  #input = (event: Event) => {
    if (event.target instanceof HTMLInputElement) this.#setView({ ...this.#choices, query: event.target.value });
  };

  #setLayout = (layout: LibraryLayout) => {
    this.#setView({ ...this.#choices, layout });
  };

  #clearSearch = () => {
    this.#setView({ ...this.#choices, query: "" });
    this.querySelector<HTMLInputElement>("input[type=search]")?.focus();
  };

  #showAll = () => {
    this.#filters.reset();
    this.#setView({ ...this.#choices, query: "", filters: clearLibraryFilters(this.#choices.filters) });
    this.querySelector<HTMLInputElement>("input[type=search]")?.focus();
  };

  #coverFailed = (source: string) => {
    this.#failedCovers.add(source);
    this.requestUpdate();
  };

  #signIn() {
    return html`<section class="card projects-library-panel">
      ${libraryBanner("Library requires sign-in. Sign in again to continue.")}
      ${
        projectsIngress(this.ownerDocument)
          ? nothing
          : html`<a class="projects-library-open" href=${signInHref(this.ownerDocument)}>Sign in</a>`
      }
    </section>`;
  }

  protected override render() {
    const view = this.#library.value;
    const status = readFailure(view);
    if (view?.status === "signed-out" || status === 401) return html`${this.#heading(false)}${this.#signIn()}`;
    const data = view && "data" in view && status !== 403 ? view.data : undefined;
    return this.#libraryView(data, view?.status);
  }

  #libraryView(data: Library | undefined, status: string | undefined) {
    return html`${this.#heading(Boolean(data?.storage_configured))}
      ${this.#feedback(status, Boolean(data))}
      ${data ? this.#contents(data) : nothing}`;
  }

  #heading(canImport: boolean) {
    return html`<header class="projects-library-heading">
      <h1 class="projects-library-title" tabindex="-1">Library</h1>
      ${canImport ? importLink(undefined, "projects-library-open") : nothing}
    </header>`;
  }

  #feedback(status: string | undefined, stale: boolean) {
    if (!status || status === "loading") return html`<p role="status">Loading Library…</p>`;
    if (status === "not-installed") return libraryBanner("Projects is not installed.");
    if (status !== "failed") return nothing;
    return html`<section class="card projects-library-panel">
      ${
        stale
          ? libraryBanner("Could not refresh the Library. Saved projects shown may be out of date.", "refresh_failed")
          : libraryBanner("Could not load the Library.", "load_failed")
      }
      <button class="secondary projects-library-button" type="button" @click=${() => this.#library.retry()}>Try again</button>
    </section>`;
  }

  #contents({ projects, storage_configured: canImport }: Library) {
    return html`${canImport === false ? libraryBanner(storageSetup(this.ownerDocument), "no_storage_location") : nothing}
      ${projects.length ? this.#list(projects) : emptyLibrary(canImport)}`;
  }

  #list(projects: Library["projects"]) {
    const { query, layout, filters } = this.#choices;
    const matches = libraryResults(projects, query, filters);
    return html`<section class="projects-library-results" aria-label="Saved projects">
      ${libraryToolbar(
        layout,
        this.#setLayout,
        html`<label class="projects-library-search">Search projects
        <input class="projects-library-search-input" type="search"
          placeholder="Title, creator, license or source" .value=${query} @input=${this.#input}>
      </label>`,
        this.#filters.button(),
      )}
      ${this.#filters.render(projects, query)}
      ${libraryResultSummary(matches.length, query, filters, this.#clearSearch)}
      ${
        matches.length
          ? savedProjects(matches, layout, {
              page: this.ownerDocument,
              runtime: this.#bound,
              failed: this.#failedCovers,
              onError: this.#coverFailed,
            })
          : noLibraryMatches(query, projects.length, this.#showAll)
      }
    </section>`;
  }
}

function readFailure(value: ResourceController<Library>["value"]) {
  return value?.status === "failed" && value.error instanceof LibraryReadError ? value.error.status : undefined;
}

function libraryBanner(content: unknown, code?: string) {
  return banner(content, code, "projects-library-banner");
}

function emptyLibrary(canImport: boolean) {
  return html`<section class="card projects-library-panel">
    <h3 class="projects-library-subtitle">No saved projects yet</h3>
    <p class="projects-library-description">${
      canImport
        ? "Add a design, its CAD and mesh files, or a print profile."
        : "Once a storage location is configured, you can add files from your device."
    }</p>
    ${projectLink(DISCOVER, "Go to Discover", { className: "projects-library-chip", returnKey: "empty-discover" })}
  </section>`;
}

export { ProjectsLibrary as element };
