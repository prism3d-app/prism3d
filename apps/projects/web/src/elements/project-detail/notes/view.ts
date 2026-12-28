import type { ReadValue } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { type NoteChange, type ProjectNote, validNoteText } from "../../../project-notes/api";
import { banner, fieldValue } from "../ui";

interface View {
  readonly title: string | undefined;
  readonly heading: string;
  readonly field: string;
  readonly add: string;
  readonly blocked: boolean;
  readonly value: ReadValue<readonly ProjectNote[]> | undefined;
  readonly writable: boolean;
  readonly write: "idle" | "saving" | "refused" | "unconfirmed";
  readonly notice: string;
  readonly draft: string | undefined;
  readonly start: () => void;
  readonly change: (text: string) => void;
  readonly submit: () => void;
  readonly save: (change: NoteChange) => void;
  readonly check: () => void;
  readonly cancel: () => void;
  readonly close: () => void;
  readonly escape: (event: KeyboardEvent) => void;
}

const button = "projects-project-detail-chip projects-project-detail-note-button";
const action = "projects-project-detail-action projects-project-detail-note-button";

export function notesView(view: View) {
  return html`<section class="projects-project-detail-notes" aria-labelledby=${view.heading}
    data-state=${notesState(view)} @keydown=${view.escape}>
    <h2 class="projects-project-detail-title" id=${view.heading} tabindex="-1">Notes</h2>
    <div class="card projects-project-detail-notes-card">
      ${view.title ? html`<p class="projects-project-detail-meta">${view.title}</p>` : nothing}
      ${contents(view)}
      <div class="projects-project-detail-notes-actions">
        ${
          view.value?.status === "ready" && view.draft === undefined && !view.blocked
            ? html`<button id=${view.add} class=${button} type="button" aria-disabled=${!view.writable} @click=${view.start}>Add note</button>`
            : nothing
        }
        <button class=${button} type="button" @click=${view.close}>Project</button>
      </div>
    </div>
  </section>`;
}

function notesState({ value, blocked }: View) {
  if (blocked) return "denied";
  if (value?.status === "ready") return value.data.length ? "ready" : "empty";
  return value?.status === "loading" || !value ? "loading" : "failed";
}

function contents(view: View) {
  const { value } = view;
  if (view.blocked) return banner("notes_access_lost", "You no longer have access to these notes.");
  if (!value || value.status === "loading") return html`<p role="status">Loading notes…</p>`;
  if (value.status !== "ready") {
    return html`${banner("notes_load_failed", "Could not load notes.")}
      <div><button class=${button} type="button" @click=${view.check}>Try again</button></div>`;
  }
  return html`
    ${
      value.data.length
        ? html`<ul class="projects-project-detail-note-list" role="list">
      ${repeat(
        value.data,
        ({ id }) => id,
        (note) => row(note, view),
      )}
    </ul>`
        : html`<p>No notes yet.</p>`
    }
    ${view.draft === undefined ? nothing : composer(view, view.draft)}
    ${feedback(view)}`;
}

function row(note: ProjectNote, view: View) {
  const personal = note.visibility === "personal";
  const text = `${view.heading}-${note.id}`;
  return html`<li class="projects-project-detail-note" data-visibility=${note.visibility}>
    <strong>${personal ? "Only me" : "Workspace"}</strong>
    <p class="projects-project-detail-note-text" id=${text}>${note.text}</p>
    ${
      note.is_author
        ? html`<button class=${action} type="button" aria-describedby=${text} aria-disabled=${!view.writable}
      @click=${() => view.save({ kind: "visibility", id: note.id, visibility: personal ? "workspace" : "personal" })}>
      ${personal ? "Show this note to workspace" : "Make this note personal"}
    </button>`
        : nothing
    }
  </li>`;
}

function composer(view: View, text: string) {
  const valid = validNoteText(text);
  return html`<form class="projects-project-detail-note-composer" aria-label="Add note" @submit=${(
    event: SubmitEvent,
  ) => {
    event.preventDefault();
    view.submit();
  }}>
    <label for=${view.field}>Note</label>
    <textarea id=${view.field} class="projects-project-detail-input projects-project-detail-note-input" rows="3" required
      .value=${text} ?readonly=${view.write === "saving"}
      aria-describedby=${`${view.field}-hint`} @input=${(event: Event) => view.change(fieldValue(event))}></textarea>
    <p id=${`${view.field}-hint`} class="projects-project-detail-meta">
      ${!valid && text.trim() ? "Use up to 4,000 bytes of note text." : "New notes are visible only to you."}
    </p>
    <div class="projects-project-detail-notes-actions">
      <button class=${action} type="submit" ?disabled=${!valid || !view.writable}>Save note</button>
      <button class=${button} type="button" ?disabled=${view.write === "saving"} @click=${view.cancel}>Cancel</button>
    </div>
  </form>`;
}

function feedback(view: View) {
  if (view.write === "refused") return banner("notes_save_refused", "Could not save the note change. Try again.");
  if (view.write === "unconfirmed") {
    return html`${banner("notes_save_unconfirmed", "Could not confirm the change. Check your notes before trying again.")}
      <div><button class=${button} type="button" @click=${view.check}>Check notes</button></div>`;
  }
  const status = view.write === "saving" ? "Saving…" : view.notice;
  return html`<p class="projects-project-detail-note-feedback" role="status" ?data-empty=${!status}>${status}</p>`;
}

export function savedMessage(change: NoteChange) {
  return change.kind === "add" ? "Note saved." : "Visibility change saved.";
}
