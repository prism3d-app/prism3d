import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { PrintPage, PrintRun } from "./recorded-data";
import { recordedDetail, runInfo } from "./recorded-detail";
import type { RecordedHistory } from "./recorded-history";
import "./recorded.css";

const messages = {
  loading: "Loading print history…",
  denied: "You no longer have access to these readings.",
  changed: "The original printer or reading source is no longer available. No replacement data is shown.",
  failed: "Could not load print history. Try again.",
  budget: "This selection is too large to read.",
  "not-installed": "Printers is not installed.",
};

function row(run: PrintRun, history: RecordedHistory) {
  const { label, outcome, start } = runInfo(run);
  const description = `${run.name || "Untitled print"} · ${start} · ${outcome}`;
  const id = `${history.layout.id}-${run.job_id}`;
  return html`<li>
    <button type="button" class="printers-history-row" aria-label=${label} aria-describedby=${id}
      data-focus=${run.job_id} data-outcome=${run.outcome ?? "active"} @click=${() => history.open(run)}>
      <span>${label}</span>
      <span class="printers-history-row-detail" id=${id}>${description}</span>
      <span class="printers-history-chevron" aria-hidden="true">›</span>
    </button>
  </li>`;
}

function printList(history: RecordedHistory, page: PrintPage) {
  return html`<section class="printers-history-card">
    <h2 class="printers-history-title" data-focus="title" tabindex="-1">Print history</h2>
    ${
      page.prints.length
        ? html`<p class="printers-history-copy">Select a recorded attempt, not a filename.</p>
      <ul class="printers-history-list" aria-label="Recorded prints">
        ${repeat(
          page.prints,
          (run) => run.job_id,
          (run) => row(run, history),
        )}
      </ul>`
        : html`<p class="printers-history-copy" role="status">No recorded prints on this page.</p>`
    }
    <div class="printers-history-options">
      ${history.hasNewer ? html`<button type="button" class="chip" @click=${() => history.page(null)}>Newer prints</button>` : nothing}
      ${page.next ? html`<button type="button" class="chip" @click=${() => history.page(page.next)}>Older prints</button>` : nothing}
      <button type="button" data-action="primary" @click=${history.close}>Close</button>
    </div>
  </section>
  <aside class="printers-history-card">
    <h2 class="printers-history-title">Recorded intervals</h2>
    <p class="printers-history-copy">Only authorized print records appear. A live job below the recording threshold has no history entry yet.</p>
  </aside>`;
}

function content(history: RecordedHistory) {
  const { view } = history;
  if (view.status === "detail") return recordedDetail(history, view);
  if ("page" in view) return printList(history, view.page);
  const loading = view.status === "loading";
  return html`<section class="printers-history-card">
    <h2 class="printers-history-title" data-focus="title" tabindex="-1">Print history</h2>
    <p class="printers-history-copy" role=${loading ? "status" : "alert"} data-focus="alert" tabindex="-1">${messages[view.status]}</p>
    <div class="printers-history-options">
      ${view.status === "failed" ? html`<button type="button" data-action="primary" @click=${history.retry}>Try again</button>` : nothing}
      ${history.inRun && view.status !== "denied" ? html`<button type="button" data-action="secondary" @click=${history.list}>Print history</button>` : nothing}
      <button type="button" data-action="secondary" @click=${history.close}>Close</button>
    </div>
  </section>`;
}

function state(view: RecordedHistory["view"]) {
  if (view.status !== "detail") return view.status;
  if (!view.channel) return "no-channels";
  return view.result.status === "archive" ? view.result.archive.state : view.result.status;
}

export function recordedView(history: RecordedHistory) {
  return html`<section aria-label="History" data-history-state=${state(history.view)}
      @keydown=${history.escape}>
    <header class="heading printers-history-banner">
      <div><h1>Printers</h1></div>
      <button type="button" class="chip" @click=${history.close}>‹ Fleet</button>
    </header>
    <div class="printers-history-cards">${content(history)}</div>
  </section>`;
}
