import { html, nothing } from "lit";
import { guard } from "lit/directives/guard.js";
import { ref } from "lit/directives/ref.js";
import { archivePages, archiveView } from "./archive-view";
import { printChart } from "./print-chart";
import { channelName, printSummary } from "./print-summary";
import { channelButtons } from "./print-view";
import type { Archive, PrintRun, SessionGap } from "./recorded-data";
import type { RecordedHistory } from "./recorded-history";

const captions = { succeeded: "Finished", failed: "Failed", interrupted: "Interrupted" };
const dates = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
const times = new Intl.DateTimeFormat(undefined, { timeStyle: "medium" });

function interval(print: PrintRun, start: string) {
  if (!print.ended_at) return `${start} – now`;
  const end = new Date(print.ended_at);
  const format = new Date(print.started_at).toDateString() === end.toDateString() ? times : dates;
  return html`<time datetime=${print.started_at}>${start}</time> – <time datetime=${print.ended_at}>${format.format(end)}</time>`;
}

export function runInfo(run: PrintRun) {
  const label = `${run.printer_name || "Printer"} · Run ${run.job_id.slice(-8)}`;
  const outcome = run.outcome ? captions[run.outcome] : "In progress";
  const start = dates.format(new Date(run.started_at));
  return { label, outcome, start };
}

type Detail = Extract<RecordedHistory["view"], { status: "detail" }>;
type Result = Detail["result"];
const states = {
  verified: [
    "Verified archive",
    "No session gaps were reported. An unavailable reading still indicates a channel outage.",
  ],
  verified_partial: [
    "Verified archive · Incomplete",
    "Some readings are missing. These recording limits are separate from channel outages.",
  ],
  not_saved: ["No recording", "No session archive was saved for this print and reading."],
  pending: ["Recording pending", "Publication is unfinished. Check again after the archive is verified."],
  expired: ["Recording expired", "The recording is no longer kept. This does not change the print outcome."],
  unavailable: [
    "Recording unavailable",
    "The recording could not be read or verified. No unverified readings are shown.",
  ],
  over_budget: [
    "Recording too large",
    "This recording could not be verified within the read limit. No partial response is shown.",
  ],
} satisfies Record<Archive["state"], [string, string]>;
const reasons = {
  capacity: "Capture limit reached. The exact missing times are unknown; the last reading is not a cutoff.",
  interrupted: "Recording was interrupted.",
  sampled: "The recording kept selected samples only.",
  disabled: "Archive input was turned off.",
} satisfies Record<SessionGap["reason"], string>;

function archiveNote(archive: Archive, retry: () => void) {
  const [title, copy] = states[archive.state];
  const limits = archive.state === "verified_partial" ? new Set(archive.session_gaps.map((gap) => gap.reason)) : [];
  return html`<div role="status" class="printers-history-context" data-archive=${archive.state}>
    <h2 class="printers-history-title">${title}</h2>
    <p class="printers-history-copy">${copy}</p>
    ${Array.from(limits, (reason) => html`<p class="printers-history-copy" data-limit=${reason}>${reasons[reason]}</p>`)}
  </div>
  ${
    ["pending", "unavailable", "over_budget"].includes(archive.state)
      ? html`<button type="button" data-action="primary" @click=${retry}>Try again</button>`
      : nothing
  }`;
}

function sourceNote(history: RecordedHistory, detail: Detail) {
  if (history.source === "archive")
    return detail.result.status === "archive"
      ? archiveNote(detail.result.archive, history.retry)
      : html`<h2 class="printers-history-title">Session archive</h2>
        <p class="printers-history-copy">Only verified readings for this run and channel can be shown.</p>`;
  if (!detail.print.ended_at)
    return html`<h2 class="printers-history-title">Still recording</h2>
    <p class="printers-history-copy">An open print cannot be read as a verified archive.</p>`;
  if (!detail.channel)
    return html`<h2 class="printers-history-title">No matching source</h2>
    <p class="printers-history-copy">This run has no reading linked to its original printer connection.</p>`;
  return html`<h2 class="printers-history-title">Session archive</h2>
    <p class="printers-history-copy">The print outcome does not determine what was recorded. Check for an archive even if the graph is no longer kept.</p>
    <button type="button" data-action="primary" data-focus="archive" @click=${history.switchSource}>View archive</button>`;
}

function pageControls(history: RecordedHistory, pages: number) {
  if (pages <= 1) return nothing;
  const { layout } = history;
  return html`<div class="printers-history-options">
    <button type="button" class="chip" data-focus="previous" ?disabled=${layout.page === 0} @click=${() => layout.move(layout.page - 1)}>Previous readings</button>
    <span role="status">${layout.page + 1} of ${pages}</span>
    <button type="button" class="chip" data-focus="next" ?disabled=${layout.page >= pages - 1} @click=${() => layout.move(layout.page + 1)}>Next readings</button>
  </div>`;
}

function readings(history: RecordedHistory, result: Result, name: string) {
  const { layout } = history;
  if (result.status === "loading") return html`<p class="printers-history-copy" role="status">Loading readings…</p>`;
  if (result.status === "budget")
    return html`<p class="printers-history-copy" role="alert">This interval is too large for the retained graph.</p>`;
  if (result.status === "failed")
    return html`<p class="printers-history-copy" role="alert">Could not read this selection.</p>
    <button type="button" data-action="secondary" @click=${history.retry}>Try again</button>`;
  const plot = layout.plot(name);
  const table = layout.table;
  if ("archive" in result) {
    const pages = archivePages(result.archive);
    return html`${archiveView(result.archive, plot, table, layout.page)}
      ${pageControls(history, pages)}${pages ? tableToggle(history) : nothing}`;
  }
  const graph = result.graph;
  if (!graph.points.length) return printSummary(graph, name);
  const chart = guard([graph, name, table, plot.width, plot.pointer], () => printChart({ ...plot, graph, table }));
  return html`${table ? chart : html`<div class="printers-history-chart">${chart}</div>`}
    ${printSummary(graph, name)}
    ${tableToggle(history)}`;
}

function tableToggle(history: RecordedHistory) {
  return html`<button type="button" class="printers-history-toggle" data-focus="table" data-action="primary" @click=${history.layout.toggle}>${history.layout.table ? "Chart" : "Table"}</button>`;
}

export function recordedDetail(history: RecordedHistory, detail: Detail) {
  const { print, channel, result } = detail;
  const { label, outcome, start } = runInfo(print);
  const archive = history.source === "archive";
  return html`<section class="printers-history-card" aria-label="Recorded print" data-source=${history.source}
      data-job=${print.job_id} data-outcome=${print.outcome ?? "active"}>
    <h2 class="printers-history-title" data-focus="title" tabindex="-1">${print.name || "Recorded print"}</h2>
    <p class="printers-history-copy">${label} · ${outcome}</p>
    <p class="printers-history-copy">${interval(print, start)}</p>
    <strong aria-live="polite">${archive ? "Session archive" : "Retained graph"}</strong>
    ${channelButtons(print, channel, history.choose)}
    <div class="printers-history-print printers-history-plot-column" ${ref(history.layout.column)}>
      ${
        channel
          ? readings(history, result, channelName(channel, print.channels))
          : html`<p class="printers-history-copy" role="status">No eligible readings for this run.</p>`
      }
    </div>
    <div class="printers-history-options">
      ${archive ? html`<button type="button" data-focus="back" data-action="secondary" @click=${history.switchSource}>Back</button>` : nothing}
      <button type="button" data-focus="list" data-action="secondary" @click=${history.list}>Print history</button>
    </div>
  </section>
  <aside class="printers-history-card">${sourceNote(history, detail)}</aside>`;
}
