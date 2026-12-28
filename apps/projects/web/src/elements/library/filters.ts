import { html, type LitElement, nothing } from "lit";
import { newId } from "../../screen/id";
import type { Project } from "../../screen/library";
import {
  clearLibraryFilters,
  hasLibraryFilters,
  type LibraryFilters,
  libraryResults,
  librarySorts,
} from "../../screen/library-view";
import { listedChoice, priorities, stages, statuses } from "../../screen/project-organization";

type Field = keyof LibraryFilters;
type Labels = { [K in Field]: Record<LibraryFilters[K], string> };
const choices: Labels = {
  sort: librarySorts,
  stage: { all: "All stages", ...stages, unset: "Not set" },
  priority: { all: "All priorities", ...priorities },
  status: { all: "All statuses", ...statuses },
};
const fields = { sort: "Sort", stage: "Stage", priority: "Priority", status: "Status" };

function withLibraryChoice(state: LibraryFilters, field: string, value: string): LibraryFilters {
  if (!listedChoice(fields, field) || !listedChoice(choices[field], value)) return state;
  return { ...state, [field]: value };
}

function syncLibraryChoices(form: HTMLElement, state: LibraryFilters) {
  for (const select of form.querySelectorAll<HTMLSelectElement>(".projects-library-filter-select")) {
    if (listedChoice(fields, select.name) && select.value !== state[select.name]) select.value = state[select.name];
  }
}

type FilterActions = {
  change: (event: Event) => void;
  show: (event: SubmitEvent) => void;
  clear: () => void;
  cancel: () => void;
};

function libraryFilterPanel(id: string, count: number, actions: FilterActions) {
  return html`<section id=${id} class="card projects-library-filter-panel" aria-label="Sort &amp; filter"
    @keydown=${(event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.stopPropagation();
        actions.cancel();
      }
    }}>
    <form class="projects-library-filter-form" @submit=${actions.show}>
      <h3 class="projects-library-subtitle">Sort &amp; filter</h3>
      <div class="projects-library-filter-controls">
        ${Object.entries(fields).map(([field, label]) => filterField(field, label, actions.change))}
      </div>
      <div class="projects-library-filter-controls">
        <button class="projects-library-filter-button projects-library-filter-primary" type="submit">
          Show ${count} ${count === 1 ? "project" : "projects"}</button>
        <button class="projects-library-filter-button" type="button" @click=${actions.clear}>Clear filters</button>
        <button class="projects-library-filter-button" type="button" @click=${actions.cancel}>Cancel</button>
      </div>
    </form>
  </section>`;
}

export class LibraryFilterEditor {
  readonly #id = `projects-library-filters-${newId()}`;
  #draft: LibraryFilters | undefined;
  #focus = false;

  constructor(
    private readonly host: LitElement,
    private readonly applied: () => LibraryFilters,
    private readonly apply: (filters: LibraryFilters) => void,
  ) {}

  reset() {
    this.#draft = undefined;
    this.#focus = false;
  }

  updated() {
    if (this.#draft) syncLibraryChoices(this.host, this.#draft);
    if (!this.#focus) return;
    this.#focus = false;
    this.host.querySelector<HTMLSelectElement>(".projects-library-filter-select")?.focus();
  }

  button() {
    return html`<button type="button" class="projects-library-filter-toggle projects-library-filter-button"
      aria-expanded=${Boolean(this.#draft)} aria-controls=${this.#draft ? this.#id : nothing}
      @click=${this.#toggle}>Sort &amp; filter</button>`;
  }

  render(projects: readonly Project[], query: string) {
    if (!this.#draft) return nothing;
    return libraryFilterPanel(this.#id, libraryResults(projects, query, this.#draft).length, {
      change: this.#change,
      show: this.#commit,
      clear: this.#clear,
      cancel: this.#close,
    });
  }

  #toggle = () => {
    if (this.#draft) return this.#close();
    this.#draft = this.applied();
    this.#focus = true;
    this.host.requestUpdate();
  };

  #close = () => {
    this.reset();
    this.host.requestUpdate();
    this.host.querySelector<HTMLButtonElement>(".projects-library-filter-toggle")?.focus();
  };

  #change = (event: Event) => {
    if (!this.#draft || !(event.target instanceof HTMLSelectElement)) return;
    this.#draft = withLibraryChoice(this.#draft, event.target.name, event.target.value);
    this.host.requestUpdate();
  };

  #clear = () => {
    if (!this.#draft) return;
    this.#draft = clearLibraryFilters(this.#draft);
    this.host.requestUpdate();
  };

  #commit = (event: SubmitEvent) => {
    event.preventDefault();
    if (this.#draft) this.apply(this.#draft);
    this.#close();
  };
}

function filterField(field: string, label: string, change: (event: Event) => void) {
  if (!listedChoice(fields, field)) return nothing;
  return html`<label class="projects-library-filter-field">
    <span>${label}:</span>
    <select class="projects-library-filter-select" name=${field} aria-label=${label} @change=${change}>
      ${Object.entries(choices[field]).map(([key, text]) => html`<option value=${key}>${text}</option>`)}
    </select>
  </label>`;
}

function filterSummary(filters: LibraryFilters) {
  return [
    filters.sort === "title" ? "A–Z" : librarySorts.recent,
    filters.stage === "all" ? "" : choices.stage[filters.stage],
    filters.priority === "all" ? "" : choices.priority[filters.priority],
    filters.status === "all" ? "" : choices.status[filters.status],
  ]
    .filter(Boolean)
    .join(" · ");
}

export function libraryResultSummary(count: number, query: string, filters: LibraryFilters, clear: () => void) {
  const searching = query.trim() !== "";
  const match = searching || hasLibraryFilters(filters);
  const kind = match ? "match" : "project";
  const plural = match ? "matches" : "projects";
  return html`<div class="projects-library-result-summary">
    <p class="projects-library-count" role="status">${count} ${count === 1 ? kind : plural}</p>
    <span class="projects-library-sort-summary">${filterSummary(filters)}</span>
    ${
      searching
        ? html`<button type="button" class="projects-library-filter-button projects-library-clear-search"
      @click=${clear}>Clear search</button>`
        : nothing
    }
  </div>`;
}
