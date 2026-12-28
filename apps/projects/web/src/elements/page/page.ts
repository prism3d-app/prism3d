import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, type PropertyValues } from "lit";
import type { LibraryView } from "../../screen/library-view";
import {
  DISCOVER,
  IMPORT_PROJECT,
  inLibrary,
  inUploads,
  isLibraryList,
  LIBRARY,
  type ProjectNavigation,
  projectId,
  projectLink,
  projectPath,
} from "../../screen/navigation";
import { RouteMemory, type Visit, visit } from "../../screen/route-memory";
import { banner } from "../../screen/ui";
import "./page.css";

type Placement = { tag: string; inputs: Record<string, unknown> };

function placement(
  { path, point, importContext: context, arrived }: Visit,
  memory: RouteMemory,
): Placement | undefined {
  if (inUploads(path)) return { tag: "projects-print-uploads", inputs: { path, point, arrived } };
  if (path === DISCOVER) return { tag: "projects-discover", inputs: { arrived } };
  if (isLibraryList(path)) return { tag: "projects-library", inputs: { view: memory.view, arrived, point } };
  if (path === IMPORT_PROJECT) return { tag: "projects-import-project", inputs: { arrived, context } };
  const id = projectId(path);
  return id ? { tag: "projects-project-detail", inputs: { arrived, projectId: id } } : undefined;
}

/** Only standalone Projects also opens at its root. In the full app that is Printers. */
function ownsAddress(page: Document, standalone: boolean) {
  const path = projectPath(page.location.pathname, page);
  return (
    path === DISCOVER || inLibrary(path) || inUploads(path) || (standalone && (path === "" || path === "/index.html"))
  );
}

/** The page owns only the visit and which owner element is placed for it. */
class ProjectsPage extends LitElement {
  static override properties = {
    runtime: { attribute: false },
    standalone: { type: Boolean },
  };

  declare runtime: BrowserRuntime | undefined;
  declare standalone: boolean;
  readonly #memory = new RouteMemory();
  #visit: Visit | undefined;
  #screen: HTMLElement | undefined;
  #tag: string | undefined;
  #placementFailed = false;
  #loading: symbol | undefined;

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.ownerDocument.addEventListener("projects-navigate", this.#navigate);
    this.ownerDocument.defaultView?.addEventListener("popstate", this.#navigate);
    const here = visit(this.ownerDocument, false);
    // The host detaches the page while it cannot verify access. The same visit then resumes.
    if (this.#screen && this.#visit?.entry === here.entry && this.#visit.path === here.path) return;
    this.#visit = here;
    this.#show(here);
  }

  override disconnectedCallback() {
    this.ownerDocument.removeEventListener("projects-navigate", this.#navigate);
    this.ownerDocument.defaultView?.removeEventListener("popstate", this.#navigate);
    this.#loading = undefined;
    super.disconnectedCallback();
  }

  protected override updated(changed: PropertyValues) {
    if (changed.has("standalone")) this.#announce();
    if (!this.#loading && !this.#screen && !this.#placementFailed && this.#visit?.arrived) {
      this.querySelector<HTMLElement>(".project-missing-title")?.focus();
    }
  }

  #navigate = (event: Event) => {
    const previous = this.#visit;
    if (!ownsAddress(this.ownerDocument, this.standalone)) return;
    const next = visit(this.ownerDocument, true);
    if (!previous || previous.path === next.path) return;
    const navigation = event instanceof CustomEvent ? (event.detail as ProjectNavigation) : undefined;
    this.#memory.move(previous, next, this.ownerDocument.defaultView?.scrollY ?? 0, navigation);
    this.#visit = next;
    this.#show(next);
  };

  #show(current: Visit) {
    const target = placement(current, this.#memory);
    if (target?.tag === "projects-print-uploads" && this.#tag === target.tag && this.#screen) {
      Object.assign(this.#screen, target.inputs);
      this.#announce();
      return;
    }
    this.#screen = undefined;
    this.#placementFailed = false;
    this.#tag = target?.tag;
    this.#loading = target ? Symbol(target.tag) : undefined;
    this.#announce();
    this.requestUpdate();
    if (target) void this.#load(target, this.#loading);
  }

  async #load(target: Placement, loading: symbol | undefined) {
    const runtime = this.runtime ?? runtimeFor(this.ownerDocument);
    const screen = await runtime.place("projects", target.tag).catch(() => undefined);
    if (this.#loading !== loading || !this.isConnected) return;
    this.#screen = screen;
    this.#placementFailed = !screen;
    this.#loading = undefined;
    if (screen) {
      Object.assign(screen, target.inputs);
      if (this.runtime) Object.assign(screen, { runtime });
    }
    this.requestUpdate();
  }

  #announce() {
    if (!this.#visit) return;
    const path = this.#visit.path;
    const destination = path === DISCOVER ? "Discover" : inUploads(path) ? "Print uploads" : "Library";
    this.ownerDocument.title = `${destination} · ${this.standalone ? "Projects" : "Prism3D"}`;
    this.dispatchEvent(new Event("projects-destination", { bubbles: true }));
  }

  #scope = (event: CustomEvent<string>) => {
    if (!this.#visit || !this.#memory.scope(this.#visit, event.detail)) return;
    if (this.#tag === "projects-library" && this.#screen) {
      Object.assign(this.#screen, { view: this.#memory.view, point: undefined });
    }
  };

  #libraryView = (event: CustomEvent<LibraryView>) => {
    this.#memory.view = event.detail;
  };

  protected override render() {
    const path = this.#visit?.path ?? LIBRARY;
    const needsLibraryTitle = inLibrary(path) && (!isLibraryList(path) || !this.#screen);
    return html`${needsLibraryTitle ? html`<h1 class="projects-page-title">Library</h1>` : nothing}
      <div class="projects-outlet" @projects-scope=${this.#scope} @projects-library-view=${this.#libraryView}>
        ${this.#content()}
      </div>`;
  }

  #content() {
    if (this.#placementFailed) return banner("Projects could not load. Reload the page to try again.");
    if (this.#screen) return this.#screen;
    if (this.#loading) return html`<p role="status">Loading Projects…</p>`;
    return html`<h2 class="project-missing-title" tabindex="-1" data-missing>Project not found</h2>
      ${projectLink(LIBRARY, "← Back to Library")}
      ${banner("Project not found. It may no longer be available in your Library.", "project_not_found")}`;
  }
}

export { ProjectsPage as element };
