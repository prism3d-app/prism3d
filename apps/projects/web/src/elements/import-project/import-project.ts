import { type BrowserRuntime, type ReadValue, ResourceController, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import { GroupedIntake } from "../../intake/grouped-intake";
import { ManualImport } from "../../intake/manual-import";
import { RevisionCopy } from "../../intake/revision-start";
import { type StartMode, StartProject } from "../../intake/start-project";
import { alert, button, intakeClass, intakeId, readFeedback } from "../../intake/ui";
import { type Library, LibraryReadError, libraryResource } from "../../screen/library";
import {
  DISCOVER,
  type ImportContext,
  LIBRARY,
  navigateProjects,
  projectAddress,
  signInHref,
} from "../../screen/navigation";
import { projectsIngress } from "../../screen/owner";
import { storageSetup } from "../../screen/ui";
import { chooser } from "./chooser";
import "./import-project.css";

class ImportProject extends LitElement {
  static override properties = {
    arrived: { type: Boolean },
    context: { attribute: false },
    runtime: { attribute: false },
  };
  declare arrived: boolean | undefined;
  declare context: ImportContext | undefined;
  declare referenceReturn: string | undefined;
  declare runtime: BrowserRuntime | undefined;
  private readonly library = new ResourceController<Library>(this);
  private readonly heading = intakeId("heading");
  private readonly copyChoice = intakeId("saved-revision");
  private readonly grouped = new GroupedIntake(this);
  private readonly manual = new ManualImport(this);
  private readonly copy = new RevisionCopy(this);
  private readonly start = new StartProject(this);
  private activeRuntime: BrowserRuntime | undefined;
  private session: BrowserRuntime["session"] = null;
  private copying = false;
  private starting: StartMode | undefined;
  private focused = "";
  private announcedScope: string | undefined;

  protected override createRenderRoot() {
    return this;
  }

  protected override willUpdate() {
    const runtime = this.runtime ?? runtimeFor(this.ownerDocument);
    this.bind(runtime);
    const library = this.current;
    const active = library?.storage_configured ? runtime : undefined;
    this.grouped.use(this.listing || this.copying || this.starting ? undefined : active, library, this.attachTo);
    this.manual.use(this.listing ? active : undefined, library);
    this.copy.use(this.copying ? active : undefined);
    this.start.use(this.starting ? active : undefined, library?.importScope);
  }

  private bind(runtime: BrowserRuntime) {
    const first = !this.activeRuntime;
    if (runtime !== this.activeRuntime) {
      this.activeRuntime = runtime;
      this.library.use(runtime, libraryResource());
    }
    if (first || this.session !== runtime.session) {
      this.session = runtime.session;
      this.reset();
      if (!first) this.referenceReturn = undefined;
      if (this.source === "reference") {
        this.starting = "reference";
        if (first) this.start.reset(this.context?.bookmark);
      }
    }
  }

  protected override updated() {
    const scope = this.current?.importScope;
    if (scope && scope !== this.announcedScope) {
      this.announcedScope = scope;
      this.dispatchEvent(new CustomEvent("projects-scope", { bubbles: true, detail: scope }));
    }
    const mode = this.mode;
    if (mode === this.focused) return;
    this.focused = mode;
    if (!this.arrived && (mode === "local" || mode === "manual")) return;
    const id = mode === "review" ? this.grouped.heading : this.heading;
    this.querySelector<HTMLElement>(`#${id}`)?.focus({ preventScroll: true });
  }

  override disconnectedCallback() {
    this.reset();
    super.disconnectedCallback();
  }

  private get current() {
    const read = this.library.value;
    return read?.status === "ready" ? read.data : undefined;
  }

  private get source() {
    return new URLSearchParams(this.ownerDocument.location.search).get("source");
  }

  private get listing() {
    return this.source === "listing";
  }

  private get attachTo() {
    return new URLSearchParams(this.ownerDocument.location.search).get("project") || undefined;
  }

  private get mode() {
    if (this.listing) return "manual";
    if (this.starting) return this.starting;
    if (this.copying) return "revision";
    return this.grouped.review ? "review" : "local";
  }

  private reset() {
    this.grouped.clear();
    this.copy.clear();
    this.manual.clear();
    this.start.reset();
    this.copying = false;
    this.starting = undefined;
    this.focused = "";
  }

  protected override render() {
    if (needsSignIn(this.library.value)) {
      return html`${alert("sign_in", "Library requires sign-in. Sign in again to continue.")}
        ${
          projectsIngress(this.ownerDocument)
            ? nothing
            : html`<a class=${intakeClass("button")} href=${signInHref(this.ownerDocument)}>Sign in</a>`
        }`;
    }
    const library = this.current;
    const runtime = this.activeRuntime;
    if (!library?.storage_configured || !runtime) return this.storageFeedback(library);
    return this.importForm(library, runtime);
  }

  private importForm(library: Library, runtime: BrowserRuntime) {
    const options = { library, runtime, saved: this.saved, cancel: this.cancel };
    if (this.listing)
      return html`${heading(this.heading, "Import 3MF")}${this.manual.render({ ...options, results: this.context?.results })}`;
    if (this.copying)
      return html`${heading(this.heading, "From a saved revision")}${this.copy.render({ ...options, cancel: this.cancelCopy })}`;
    if (this.starting)
      return html`${heading(this.heading, this.starting === "idea" ? "Write an idea" : "Save a link")}
        ${this.start.render({ ...options, scope: library.importScope, mode: this.starting, cancel: this.cancelStart })}`;
    const review = this.grouped.review;
    if (review) return this.grouped.renderReview(review, options);
    return this.choose(library);
  }

  private choose(library: Library) {
    const target = this.attachTo;
    const project = target ? library.projects.find(({ id, can_move }) => id === target && can_move) : undefined;
    return html`${heading(this.heading, target ? "Add files to project" : "Add to Library")}
      ${
        target && !project
          ? html`${alert("destination_unavailable", "This project is not available for import.")}${button("Back to Library", this.backToLibrary)}`
          : chooser({
              library,
              project: project?.title,
              grouped: this.grouped,
              savedRevisionId: this.copyChoice,
              startCopy: (scope) => this.startCopy(scope),
              start: (mode) => this.begin(mode),
              cancel: this.cancel,
            })
      }`;
  }

  private storageFeedback(library?: Library) {
    return html`${heading(this.heading, this.listing ? "Import 3MF" : "Add to Library")}
      ${readFeedback(this.library.value, "Checking storage locations…", "Could not check if storage is configured.", () => this.library.retry())}
      ${
        library?.storage_configured === false
          ? html`<p class=${`banner ${intakeClass("alert")}`} role="alert" data-error="no_storage_location">
        ${storageSetup(this.ownerDocument)}
      </p>`
          : nothing
      }
      ${button("Cancel", this.cancel, { secondary: true })}`;
  }

  private startCopy(scope: string) {
    this.copy.begin(scope);
    this.copying = true;
    this.requestUpdate();
  }

  private cancelCopy = () => {
    this.copy.clear();
    this.copying = false;
    // The chooser was replaced on entry, so find the equivalent new control.
    void this.updateComplete.then(() => {
      this.querySelector<HTMLButtonElement>(`#${this.copyChoice}`)?.focus({ preventScroll: true });
    });
  };

  private saved = (id: string) => navigateProjects(projectAddress(id), true, undefined, undefined, this.ownerDocument);
  private backToLibrary = () => navigateProjects(LIBRARY, true, undefined, undefined, this.ownerDocument);
  private cancel = () => {
    const id = this.attachTo;
    if (id) return this.saved(id);
    const destination = this.source === "reference" ? (this.referenceReturn ?? DISCOVER) : LIBRARY;
    navigateProjects(destination, true, undefined, undefined, this.ownerDocument);
  };

  private begin(mode: StartMode) {
    this.start.reset();
    this.starting = mode;
    this.requestUpdate();
  }

  private cancelStart = () => {
    if (this.source === "reference") {
      this.cancel();
      return;
    }
    const label = this.starting === "idea" ? "Write an idea" : "Save a link only";
    this.start.reset();
    this.starting = undefined;
    this.requestUpdate();
    void this.updateComplete.then(() => {
      Array.from(this.querySelectorAll("button"))
        .find((button) => button.textContent === label)
        ?.focus();
    });
  };
}

function heading(id: string, title: string) {
  return html`<h2 id=${id} class=${intakeClass("heading")} tabindex="-1">${title}</h2>`;
}

function needsSignIn(value?: ReadValue<Library>) {
  if (value?.status === "signed-out") return true;
  return value?.status === "failed" && value.error instanceof LibraryReadError && value.error.status === 401;
}

export { ImportProject as element };
