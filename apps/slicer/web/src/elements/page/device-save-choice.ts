import { isRecord } from "@prism3d/shared/cad/shape";
import type { BrowserRuntime, ReadValue, Resource } from "@prism3d/shared/runtime";
import { html, nothing, type TemplateResult } from "lit";
import type { Destination } from "../../server/save";

type Project = { readonly id: string; readonly title: string };
export type ProjectChoice = { readonly destination: Destination; readonly title: string };

function editableProject(entry: unknown): Project | undefined {
  if (!isRecord(entry) || entry["can_move"] !== true) return undefined;
  const { id, title } = entry;
  if (typeof id !== "string" || !id || typeof title !== "string" || !title) throw new Error("Invalid project");
  return { id, title };
}

const projects: Resource<readonly Project[]> = {
  owner: { id: "projects" },
  key: ["device-save-destinations"],
  staleTime: 0,
  async read({ request }) {
    const response = await request("library", { redirect: "error" });
    if (!response.ok) throw new Error("Library unavailable");
    const value: unknown = await response.json();
    if (!isRecord(value) || !Array.isArray(value["projects"])) throw new Error("Invalid Library response");
    return (value["projects"] as unknown[]).map(editableProject).filter((entry) => entry !== undefined);
  },
};

type Step = { readonly kind: "start" | "existing" | "new" } | ({ readonly kind: "confirm" } & ProjectChoice);

export const saveTitle = "Save to Library";
const projectNameLimit = 160;
const title = (text: string) => html`<h2 class="slicer-page-save-title" tabindex="-1">${text}</h2>`;
const row = (label: string, detail: string, choose: () => void, first = false) =>
  html`<li><button type="button" class="slicer-page-save-row" ?autofocus=${first} @click=${choose}>
    <span>${label}<small class="slicer-page-save-row-detail">${detail}</small></span><span aria-hidden="true">›</span>
  </button></li>`;

/** The chooser only reads Projects. Confirmation is the first step that can publish. */
export class DeviceSaveChoice {
  #step: Step = { kind: "start" };
  #name = "";
  #value: ReadValue<readonly Project[]> | undefined;
  #watch: { unsubscribe(): void; retry(): void } | undefined;

  constructor(
    private readonly runtime: BrowserRuntime,
    private readonly fileName: string,
    private readonly plate: string,
    private readonly update: () => void,
    private readonly cancel: () => void,
    private readonly submit: (choice: ProjectChoice) => void,
  ) {}

  close() {
    this.#watch?.unsubscribe();
    this.#watch = undefined;
  }

  #go(step: Step) {
    this.#step = step;
    if (step.kind === "existing") {
      this.#watch ??= this.runtime.watch(projects, (value) => {
        this.#value = value;
        this.update();
      });
    } else {
      this.close();
    }
    this.update();
  }

  render() {
    const { kind } = this.#step;
    if (kind === "confirm") return this.#confirm(this.#step);
    if (kind === "existing") return html`${title("Choose an existing project")} ${this.#list()} ${this.#actions()}`;
    if (kind === "new") return this.#new();
    return html`
      ${title(saveTitle)}
      <p class="slicer-page-caption">${this.fileName} / This device</p>
      <p class="slicer-page-caption">Choose a project for the source file and its sliced result.
        Nothing is saved until you confirm. The device file stays unchanged.</p>
      <ul class="slicer-page-save-destinations">
        ${row("Existing project", "Choose a project you can edit", () => this.#go({ kind: "existing" }), true)}
        ${row("New project", "Name a project for this file", () => this.#go({ kind: "new" }))}
      </ul>
      ${this.#actions(false)}`;
  }

  #list() {
    const value = this.#value;
    if (!value || value.status === "loading") return html`<p role="status">Loading projects…</p>`;
    if (value.status !== "ready") {
      return html`<p role="alert">Could not load the project list.</p>
        <button type="button" data-action="secondary" autofocus @click=${() => this.#watch?.retry()}>Try again</button>`;
    }
    if (value.data.length === 0) return html`<p>There’s no project you can edit yet.</p>`;
    return html`<ul class="slicer-page-save-destinations">
      ${value.data.map(({ id, title }, index) =>
        row(
          title,
          "You can edit",
          () => this.#go({ kind: "confirm", destination: { type: "existing", project_id: id }, title }),
          index === 0,
        ),
      )}
    </ul>`;
  }

  #new() {
    const review = (event: SubmitEvent) => {
      event.preventDefault();
      if (!(event.currentTarget instanceof HTMLFormElement)) return;
      const input = event.currentTarget.querySelector("input");
      const name = input?.value.trim();
      if (name) this.#go({ kind: "confirm", destination: { type: "new", title: name }, title: name });
      else input?.focus();
    };
    return html`${title("Name a new project")}
      <form class="slicer-page-save-project-form" @submit=${review}>
        <label class="slicer-page-save-project-field">Project name
          <input type="text" required maxlength=${projectNameLimit} autofocus .value=${this.#name}
            @input=${({ currentTarget }: Event) => {
              if (currentTarget instanceof HTMLInputElement) this.#name = currentTarget.value;
            }}>
        </label>
        ${this.#actions("start", html`<button type="submit" data-action="primary">Review save</button>`)}
      </form>`;
  }

  #confirm(choice: ProjectChoice) {
    const { destination, title: project } = choice;
    return html`${title(`Save to ${project}?`)}
      <p class="slicer-page-caption">${this.fileName} / This device</p>
      <p>This saves a copy of the source file and the sliced result for ${this.plate} to Library. The device file stays unchanged.</p>
      ${this.#actions(
        destination.type,
        html`<button type="button" data-action="primary" autofocus
        @click=${() => this.submit(choice)}>Save to Library</button>`,
      )} `;
  }

  #actions(back: "start" | "existing" | "new" | false = "start", primary: TemplateResult | typeof nothing = nothing) {
    return html`<div class="slicer-page-save-actions">
      ${back ? html`<button type="button" data-action="secondary" @click=${() => this.#go({ kind: back })}>Back</button>` : nothing}
      ${primary}
      <button type="button" data-action="secondary" @click=${this.cancel}>Cancel</button>
    </div>`;
  }
}
