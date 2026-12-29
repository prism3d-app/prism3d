import { ResourceController, runtimeFor, type Session } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import {
  type Change,
  changeLog,
  type Draft,
  type Entry,
  type LogAnswer,
  logResource,
  namesResource,
  type Printer,
  type ProfileId,
  type WriteResult,
} from "./api";
import { addForm, collect, editForm, removal } from "./editor";
import { history, logHeading, printerLinks } from "./history";
import "./maintenance.css";

type View =
  | { readonly kind: "log" }
  | { readonly kind: "add" }
  | { readonly kind: "correct" | "remove"; readonly entry: Entry; readonly draft: Draft };

const logPath = "/printers/maintenance";
const messages = {
  failed: "The change could not be saved. Try again.",
  invalid: "Check the date and text fields, then try again.",
  missing: "That printer or entry is no longer available.",
  forbidden: "You no longer have permission to make that change.",
} as const;
type Notice = keyof typeof messages;

class Maintenance extends LitElement {
  private readonly log = new ResourceController<LogAnswer>(this);
  private readonly authors = new ResourceController<ReadonlyMap<ProfileId, string>>(this);
  private profiles: string | undefined;
  private view: View = { kind: "log" };
  private session: Session | null = null;
  private pending: Change | undefined;
  private notice: Notice | undefined;
  private focusNext = false;

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.log.use(runtimeFor(this.ownerDocument), logResource);
  }

  override disconnectedCallback() {
    this.resetVisit();
    super.disconnectedCallback();
  }

  protected override willUpdate() {
    const runtime = runtimeFor(this.ownerDocument);
    if (this.session !== runtime.session) {
      this.session = runtime.session;
      this.resetVisit();
    }
    const entries = this.entries();
    const ids = [...new Set(entries.map((entry) => entry.author_id))].sort();
    const key = JSON.stringify(ids);
    if (key !== this.profiles) {
      this.profiles = key;
      this.authors.use(runtime, ids.length > 0 ? namesResource(ids) : undefined);
    }
  }

  protected override updated() {
    if (!this.focusNext) return;
    this.focusNext = false;
    (
      this.querySelector<HTMLElement>(".printers-maintenance-title[tabindex]") ?? this.querySelector<HTMLElement>("h1")
    )?.focus();
  }

  private get selected() {
    return new URLSearchParams(this.ownerDocument.location.search).get("printer");
  }

  private get data() {
    const value = this.log.value;
    return value?.status === "ready" && value.data.status === "ready" ? value.data.log : undefined;
  }

  private entries() {
    const entries = this.data?.entries ?? [];
    const selected = this.selected;
    return selected === null ? entries : entries.filter((entry) => entry.printer_id === selected);
  }

  private href = (printer?: Printer) =>
    appHref(printer ? `${logPath}?printer=${encodeURIComponent(printer.id)}` : logPath, this.ownerDocument);

  private author = (entry: Entry) => {
    const read = this.authors.value;
    if (read?.status === "ready") {
      const name = read.data.get(entry.author_id);
      if (name) return name;
    }
    return entry.author_id === this.session?.access.profile ? "You" : "Unknown profile";
  };

  private resetVisit() {
    this.view = { kind: "log" };
    this.pending = undefined;
    this.notice = undefined;
    this.focusNext = false;
  }

  private show(view: View, notice?: Notice) {
    this.view = view;
    this.notice = notice;
    this.focusNext = true;
    this.requestUpdate();
  }

  private async write(change: Change) {
    if (this.pending) return;
    this.pending = change;
    this.notice = undefined;
    this.requestUpdate();
    const result = await runtimeFor(this.ownerDocument)
      .mutate(changeLog, change)
      .catch((): WriteResult => "failed");
    if (!this.isConnected || this.pending !== change) return;
    this.pending = undefined;
    if (result === "failed" || result === "invalid") {
      this.notice = result;
      this.requestUpdate();
      return;
    }
    this.show({ kind: "log" }, result === "missing" || result === "forbidden" ? result : undefined);
  }

  private heading(selected?: Printer) {
    if (this.view.kind !== "log") {
      const back = html`<button class="link" type="button" ?disabled=${this.pending !== undefined}
          @click=${() => this.show({ kind: "log" })}>‹ ${selected?.name ?? "Maintenance"}</button>`;
      return logHeading("Maintenance", true, undefined, back);
    }
    const back = this.selected === null ? nothing : html`<a class="link-chip" href=${this.href()}>‹ Maintenance</a>`;
    const description = selected
      ? [selected.model, selected.location].filter(Boolean).join(" · ")
      : "See what was done across your printers.";
    return logHeading(selected?.name ?? "Maintenance", selected !== undefined, description, back);
  }

  private status() {
    const read = this.log.value;
    if (!read || read.status === "loading") return html`<p role="status">Loading maintenance history…</p>`;
    if (read.status === "ready" && read.data.status === "maintenance_access_changed") {
      return html`<p class="banner" role="alert" data-error="maintenance_access_changed">
        Your printer access changed.
        <button type="button" data-action="secondary" @click=${() => this.ownerDocument.defaultView?.location.reload()}>
          Reload
        </button>
      </p>`;
    }
    if (read.status === "failed") {
      return html`<p class="banner" role="alert" data-error="load_failed">
        Could not load maintenance history.
        <button type="button" data-action="secondary" @click=${() => this.log.retry()}>Try again</button>
      </p>`;
    }
    return html`<p class="banner" role="alert" data-error="no_access">Maintenance history is not available to this session.</p>`;
  }

  private editor(selected?: Printer) {
    const data = this.data;
    const view = this.view;
    if (!data || view.kind === "log") return nothing;
    const cancel = () => this.show({ kind: "log" });
    const busy = this.pending !== undefined;
    if (view.kind === "add") {
      return addForm(data.printers, selected?.id, {
        busy,
        cancel,
        save: (form) => {
          const choice = new FormData(form).get("printer");
          const printer = data.printers.find(({ id }) => id === choice);
          if (printer) void this.write({ kind: "add", printer: printer.id, draft: collect(form) });
        },
      });
    }
    const entry = data.entries.find(({ id }) => id === view.entry.id);
    const printer = data.printers.find(({ id }) => id === entry?.printer_id);
    if (!entry?.can_correct || !printer) return html`<p role="alert" class="banner">${messages.missing}</p>`;
    const author = this.author(entry);
    return view.kind === "remove"
      ? removal(
          entry,
          printer,
          author,
          { busy, cancel: () => this.show({ ...view, kind: "correct" }) },
          () => void this.write({ kind: "remove", entry }),
        )
      : editForm(entry, view.draft, printer, author, {
          busy,
          cancel,
          save: (form) => void this.write({ kind: "correct", entry, draft: collect(form) }),
          remove: (form) => this.show({ kind: "remove", entry, draft: collect(form) }),
        });
  }

  protected override render() {
    const data = this.data;
    if (!data) return html`${this.heading()}${this.status()}`;
    const selected = data.printers.find(({ id }) => id === this.selected);
    if (!selected && this.selected !== null) {
      return html`${this.heading()}<p role="status" data-result="printer-unavailable">This printer is not available.</p>`;
    }
    const editing = this.view.kind !== "log";
    return html`
      ${this.heading(selected)}
      ${this.notice ? html`<p class="banner" role="alert" data-error=${this.notice}>${messages[this.notice]}</p>` : nothing}
      ${
        editing
          ? this.editor(selected)
          : html`
              ${history(this.entries(), data.printers, selected, {
                href: this.href,
                author: this.author,
                add: () => this.show({ kind: "add" }),
                correct: (entry) => this.show({ kind: "correct", entry, draft: entry }),
              })}
              ${selected ? nothing : printerLinks(data.printers, this.href)}
            `
      }`;
  }
}

export { Maintenance as element };
