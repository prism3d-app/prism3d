import { type BrowserRuntime, type Resource, ResourceController, type WriteEffects } from "@prism3d/shared/runtime";
import type { LitElement } from "lit";
import { html } from "lit";
import { type NoteChange, notesResource, type ProjectNote, validNoteText, writeNote } from "../../../project-notes/api";
import { LibraryReadError, projectsOwner } from "../../../screen/owner";
import { denied, detailId, focusId } from "../ui";
import type { DetailVisit } from "../visit";
import { notesView, savedMessage } from "./view";
import "./notes.css";

type Open = {
  readonly kind: "open";
  readonly project: string;
  readonly runtime: BrowserRuntime;
  readonly session: BrowserRuntime["session"];
  readonly resource: Resource<readonly ProjectNote[]>;
  readonly abort: AbortController;
};
type Page = Open | { readonly kind: "closed" | "denied" };
type Write = "idle" | "saving" | "refused" | "unconfirmed";

export class ProjectNotes {
  private readonly read: ResourceController<readonly ProjectNote[]>;
  private readonly opener = detailId("notes-open");
  private readonly heading = detailId("notes-title");
  private readonly field = detailId("notes-text");
  private readonly add = detailId("notes-add");
  private page: Page = { kind: "closed" };
  private write: Write = "idle";
  private draft: string | undefined;
  private notice = "";

  constructor(
    private readonly host: LitElement,
    private readonly visit: DetailVisit,
  ) {
    this.read = new ResourceController(host);
    host.addController(this);
  }

  hostConnected() {
    this.host.ownerDocument.defaultView?.addEventListener("pagehide", this.pageHidden);
  }

  hostDisconnected() {
    this.host.ownerDocument.defaultView?.removeEventListener("pagehide", this.pageHidden);
  }

  get active() {
    return this.page.kind !== "closed";
  }

  reset() {
    this.stop();
    this.page = { kind: "closed" };
  }

  /** Drop the visit's cache as soon as a read establishes that access is gone. */
  sync() {
    if (this.page.kind === "open" && denied(this.read.value)) this.revoke();
  }

  trigger() {
    return html`<button id=${this.opener} type="button" class="link-chip" @click=${this.open}>Notes</button>`;
  }

  private open = () => {
    const { record, runtime } = this.visit;
    if (!record || !runtime?.session || runtime.session.access.role === "guest") return;
    this.observe(runtime, record.id);
    this.updateFocus(this.heading);
  };

  private observe(runtime: BrowserRuntime, project: string) {
    if (this.page.kind === "open") this.page.abort.abort();
    const resource = notesResource(project, detailId("notes-visit"));
    this.page = { kind: "open", project, runtime, session: runtime.session, resource, abort: new AbortController() };
    this.read.use(runtime, resource);
  }

  private stop() {
    if (this.page.kind === "open") this.page.abort.abort();
    this.read.use(undefined, undefined);
    this.write = "idle";
    this.draft = undefined;
    this.notice = "";
  }

  private revoke() {
    this.stop();
    this.page = { kind: "denied" };
    this.updateFocus(this.heading);
  }

  private close = () => {
    this.reset();
    this.updateFocus(this.opener);
  };

  private pageHidden = () => {
    if (!this.active) return;
    // A history snapshot can be shown before the host rechecks the session.
    this.host.querySelector(".projects-project-detail-notes")?.setAttribute("hidden", "");
    this.reset();
    this.host.requestUpdate();
  };

  private updateFocus(id: string) {
    this.host.requestUpdate();
    void this.host.updateComplete.then(() => focusId(this.host, id));
  }

  private current(page: Open) {
    return this.page === page && page.session === page.runtime.session && this.visit.record?.id === page.project;
  }

  private writableNotes() {
    const value = this.read.value;
    return value?.status === "ready" && (this.write === "idle" || this.write === "refused") ? value.data : undefined;
  }

  private beginWrite(change: NoteChange) {
    const { page } = this;
    const notes = this.writableNotes();
    if (page.kind !== "open" || !this.current(page) || !notes || !canApply(notes, change)) return;
    this.write = "saving";
    this.notice = "";
    this.host.requestUpdate();
    return page;
  }

  private save = async (change: NoteChange) => {
    const page = this.beginWrite(change);
    if (!page) return;
    try {
      await page.runtime.mutate(
        {
          owner: projectsOwner,
          transient: true,
          record: () => ["project-notes", page.project],
          write: (action, context) => writeNote(page.project, action, context, page.abort.signal),
          effects: (note, action, cache) => this.confirm(page, note, action, cache),
        },
        change,
      );
    } catch (error) {
      if (this.current(page)) this.writeFailed(error);
      return;
    }
    if (this.current(page)) this.finishWrite(change);
  };

  private finishWrite(change: NoteChange) {
    this.write = "idle";
    this.notice = savedMessage(change);
    if (change.kind === "add") {
      this.draft = undefined;
      this.updateFocus(this.add);
    } else this.host.requestUpdate();
  }

  private confirm(page: Open, note: ProjectNote, action: NoteChange, cache: WriteEffects) {
    if (!this.current(page)) return;
    const current = this.read.value;
    if (current?.status === "ready") cache.replace(page.resource, confirmedNotes(current.data, action, note));
    else cache.invalidate(page.resource.key);
  }

  private writeFailed(error: unknown) {
    if (error instanceof LibraryReadError && [401, 403, 404].includes(error.status)) {
      this.revoke();
      return;
    }
    // The write could have committed without a reply. Require a fresh read before retrying.
    this.write = error instanceof LibraryReadError && error.status < 500 ? "refused" : "unconfirmed";
    this.host.requestUpdate();
  }

  private check = () => {
    const { page } = this;
    if (page.kind !== "open" || !this.current(page)) return;
    if (this.write === "unconfirmed") {
      this.write = "idle";
      this.observe(page.runtime, page.project);
      this.updateFocus(this.heading);
    } else this.read.retry();
  };

  private begin = () => {
    if (!this.writableNotes()) return;
    this.notice = "";
    this.draft = "";
    this.updateFocus(this.field);
  };

  private cancel = () => {
    if (this.write === "saving") return;
    this.draft = undefined;
    if (this.write === "refused") this.write = "idle";
    this.updateFocus(this.add);
  };

  private escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || this.write === "saving") return;
    event.preventDefault();
    if (this.draft === undefined) this.close();
    else this.cancel();
  };

  render(title: string | undefined) {
    return notesView({
      title: this.page.kind === "open" ? title : undefined,
      heading: this.heading,
      field: this.field,
      add: this.add,
      blocked: this.page.kind === "denied",
      value: this.read.value,
      writable: this.writableNotes() !== undefined,
      write: this.write,
      notice: this.notice,
      draft: this.draft,
      start: this.begin,
      change: (text) => {
        this.draft = text;
        this.host.requestUpdate();
      },
      submit: () => {
        if (this.draft !== undefined) void this.save({ kind: "add", text: this.draft });
      },
      save: (change) => void this.save(change),
      check: this.check,
      cancel: this.cancel,
      close: this.close,
      escape: this.escape,
    });
  }
}

function canApply(notes: readonly ProjectNote[], change: NoteChange) {
  if (change.kind === "add") return validNoteText(change.text);
  return notes.some((note) => note.id === change.id && note.is_author && note.visibility !== change.visibility);
}

function confirmedNotes(notes: readonly ProjectNote[], change: NoteChange, saved: ProjectNote) {
  if (change.kind === "add" && !notes.some(({ id }) => id === saved.id)) return [...notes, saved];
  return notes.map((note) => (note.id === saved.id ? saved : note));
}
