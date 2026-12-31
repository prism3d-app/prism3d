import type { ReadValue } from "@prism3d/shared/runtime";
import { html, nothing, type TemplateResult } from "lit";
import type { Library, Project } from "../../screen/library";
import { fileCount } from "../../screen/project-presentation";
import type { DeviceCopy } from "./save-file";

/** The project it goes to. Without an ID the save creates it. */
export interface Destination {
  readonly id?: string;
  readonly title: string;
}

/** What a step shows and does. */
export interface Form {
  readonly noun: string;
  readonly summary: string;
  readonly deviceCopy: DeviceCopy | undefined;
  readonly fileName: string;
  readonly nameProblem: string | undefined;
  readonly destination: Destination | undefined;
  readonly message: string | undefined;
  readonly library: { readonly value: ReadValue<Library> | undefined; retry(): void };
  name: string;
  go(step: "start" | "existing" | "new"): void;
  goNamed(step: "existing" | "new"): void;
  choose(destination: Destination): void;
  create(title: string): void;
  save(): void;
  cancel(): void;
}

/** Library takes no longer title for a project. */
const LONGEST = 160;

const title = (text: string) => html`<h2 class="projects-save-file-title" tabindex="-1">${text}</h2>`;
const focusedTitle = (text: string) => html`<h2 class="projects-save-file-title" tabindex="-1" data-focus>${text}</h2>`;
const note = (text: string) => html`<p class="projects-save-file-note">${text}</p>`;
const about = ({ fileName, summary }: Form) =>
  html`<p class="projects-save-file-about">${[fileName, summary].filter(Boolean).join(" · ")}</p>`;

const button = (label: string, act: () => void) =>
  html`<button type="button" data-action="secondary" @click=${act}>${label}</button>`;
const actions = (...buttons: TemplateResult[]) => html`<div class="projects-save-file-actions">${buttons}</div>`;

const row = (name: string, detail: string, act: () => void) => html`
  <li>
    <button type="button" class="projects-save-file-row" @click=${act}>
      <span class="projects-save-file-label">
        <span>${name}</span><span class="projects-save-file-detail">${detail}</span>
      </span>
    </button>
  </li>`;

const typed = ({ currentTarget: input }: Event) => (input instanceof HTMLInputElement ? input.value : "");

export function startStep(form: Form) {
  const { noun, nameProblem } = form;
  return html`
    ${title("Save to Library")}
    ${
      form.deviceCopy
        ? about(form)
        : html`<label class="projects-save-file-field">
      <span>${noun.charAt(0).toUpperCase()}${noun.slice(1)} name</span>
      <input class="projects-save-file-input" autofocus maxlength=${LONGEST} .value=${form.name}
        aria-invalid=${nameProblem ? "true" : nothing} aria-describedby=${nameProblem ? "projects-save-file-problem" : nothing}
        @input=${(event: Event) => {
          form.name = typed(event);
        }} />
    </label>`
    }
    ${nameProblem ? html`<p class="projects-save-file-problem" id="projects-save-file-problem" role="alert">${nameProblem}</p>` : nothing}
    ${note(`Choose a project for this ${noun}. Until you save, only you can open it in this browser.`)}
    <ul class="projects-save-file-list">
      ${row("Existing project", "Choose a project you can edit", () => form.goNamed("existing"))}
      ${row("New project", `Name a project for this ${noun}`, () => form.goNamed("new"))}
    </ul>
    ${actions(button("Cancel", form.cancel))}`;
}

function projects(form: Form) {
  const { value } = form.library;
  if (value?.status === "ready") {
    const editable = value.data.projects.filter(({ can_move }) => can_move);
    if (!editable.length) return note("There’s no project you can edit yet.");
    const choice = ({ id, title, file_count }: Project) =>
      row(title, `${fileCount(file_count)} · You can edit`, () => form.choose({ id, title }));
    return html`<ul class="projects-save-file-list">${editable.map(choice)}</ul>`;
  }
  if (!value || value.status === "loading") return html`<p class="projects-save-file-note" role="status">Loading…</p>`;
  return html`<p class="projects-save-file-note" role="alert">Could not load the project list.</p>
    ${button("Try again", () => form.library.retry())}`;
}

export function existingStep(form: Form) {
  return html`
    ${focusedTitle("Choose an existing project")} ${about(form)} ${projects(form)}
    ${actions(
      button("Back", () => form.go("start")),
      button("Cancel", form.cancel),
    )}`;
}

export function newStep(form: Form) {
  const create = (event: SubmitEvent) => {
    event.preventDefault();
    const input = event.currentTarget instanceof HTMLFormElement && event.currentTarget.querySelector("input");
    const name = input ? input.value.trim() : "";
    if (name) form.create(name);
    else if (input) input.focus();
  };
  return html`
    ${title("Name a new project")} ${about(form)}
    <form class="projects-save-file-form" @submit=${create}>
      <label class="projects-save-file-field">
        <span>Project name</span>
        <input class="projects-save-file-input" autofocus required maxlength=${LONGEST} />
      </label>
      ${note("Your new project is created when you save.")}
      ${actions(
        html`<button type="submit" data-action="primary">${form.deviceCopy ? "Review save" : "Create and save"}</button>`,
        button("Cancel", form.cancel),
      )}
    </form>`;
}

export function confirmStep(form: Form) {
  const copy = form.deviceCopy;
  return html`
    ${title(`Save to ${form.destination?.title}?`)} ${about(form)}
    ${copy ? deviceReview(copy) : note(`This saves the whole ${form.noun} to Library as revision 1.`)}
    ${actions(
      copy?.blocked
        ? button("Back", () => form.go("start"))
        : html`<button type="button" data-action="primary" autofocus @click=${form.save}>Save to project</button>`,
      button("Cancel", form.cancel),
    )}`;
}

function deviceReview(copy: DeviceCopy) {
  return html`${note(`Original filename: ${copy.originalName}`)}
    ${note("Library saves one file: the browser copy with all its plates. The file on this device stays unchanged.")}
    ${note(copy.credit ?? "Author and license not supplied.")}
    ${
      copy.omitted.length
        ? html`<p>${copy.blocked ? "This copy cannot be saved:" : "Not kept in the saved copy:"}</p>
      <ul>${copy.omitted.map((line) => html`<li>${line}</li>`)}</ul>`
        : nothing
    }`;
}

export function savingStep({ noun, destination }: Form) {
  return html`
    ${focusedTitle(`Saving ${noun}…`)}
    <p class="projects-save-file-note" role="status">Writing revision 1 to ${destination?.title}.</p>
    ${actions(html`<button type="button" data-action="primary" disabled>Saving…</button>`)}`;
}

export function failedStep(form: Form) {
  const { noun, message } = form;
  return html`
    <div class="projects-save-file-failed" role="alert">
      ${title("Could not save")}
      <p class="projects-save-file-about">
        ${message ?? "The connection to Library was interrupted."} Your ${noun} still has all your changes.
      </p>
      ${message ? nothing : note("Check the connection and try again.")}
    </div>
    ${actions(
      html`<button type="button" data-action="primary" autofocus @click=${form.save}>Try again</button>`,
      button("Keep editing", form.cancel),
    )}`;
}
