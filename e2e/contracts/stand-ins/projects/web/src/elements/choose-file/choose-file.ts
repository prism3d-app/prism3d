import type { ChooseFiles } from "@prism3d/shared/library";
import { ResourceController, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import "./choose-file.css";

type Named = Readonly<{ id: string; title: string }>;
type Revision = Readonly<{ id: string; file_name: string }>;
type Listing = Readonly<{ projects: readonly Named[] }>;
type History = Readonly<{ files: readonly Readonly<{ id: string; revisions: readonly Revision[] }>[] }>;

const owner = { id: "projects" };

function answer<T>(path: string) {
  return {
    owner,
    key: [path],
    async read({ request }: { request: (path: string) => Promise<Response> }): Promise<T> {
      const reply = await request(path);
      if (!reply.ok) throw new Error(`Library returned ${reply.status}`);
      return reply.json();
    },
  };
}

// Test publication: render the observable contract from API data; do not reuse the owner's element or resource.
class StandInChooseFile extends LitElement {
  static override properties = { choice: { attribute: false }, project: { state: true } };

  declare choice: ChooseFiles | undefined;
  declare project: Named | undefined;
  readonly #library = new ResourceController<Listing>(this);
  readonly #files = new ResourceController<History>(this);

  protected override createRenderRoot() {
    return this;
  }

  protected override willUpdate(changed: ReadonlyMap<PropertyKey, unknown>) {
    const runtime = runtimeFor(this.ownerDocument);
    if (changed.has("choice")) {
      const extensions = this.choice?.extensions;
      this.#library.use(
        runtime,
        extensions?.length ? answer(`library?extension=${encodeURIComponent(extensions.join(","))}`) : undefined,
      );
    }
    if (changed.has("project")) {
      this.#files.use(runtime, this.project && answer(`library/${encodeURIComponent(this.project.id)}/files`));
    }
  }

  #cancel = () => this.dispatchEvent(new CustomEvent("projects-choose-cancel", { bubbles: true }));

  #choose(project: Named, fileId: string, { id, file_name }: Revision, revision: number) {
    const detail = {
      projectId: project.id,
      projectTitle: project.title,
      fileId,
      revisionId: id,
      revision,
      fileName: file_name,
    };
    this.dispatchEvent(new CustomEvent("projects-file-chosen", { bubbles: true, detail }));
  }

  #list() {
    const { value } = this.#library;
    if (value?.status !== "ready") return nothing;
    if (!value.data.projects.length)
      return html`<p role="status">No projects in Library contain a ${this.choice?.noun ?? "file"} yet.</p>`;
    return value.data.projects.map((project) => {
      const open = () => {
        this.project = project;
      };
      return html`<button type="button" @click=${open}>${project.title}</button>`;
    });
  }

  #revisions(project: Named) {
    const { value } = this.#files;
    if (value?.status !== "ready") return nothing;
    return value.data.files.flatMap(({ id, revisions }) =>
      revisions.map((entry, index) => {
        if (!this.choice?.history && index !== revisions.length - 1) return nothing;
        const revision = index + 1;
        const choose = () => this.#choose(project, id, entry, revision);
        return html`<button type="button" @click=${choose}>${entry.file_name} Revision ${revision}</button>`;
      }),
    );
  }

  protected override render() {
    const { project } = this;
    return html`<h2>${project?.title ?? "Open from Library"}</h2>
      ${project ? this.#revisions(project) : this.#list()}
      <button type="button" @click=${this.#cancel}>Cancel</button>`;
  }
}

export { StandInChooseFile as element };
