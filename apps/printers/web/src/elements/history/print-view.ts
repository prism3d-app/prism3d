import { html, nothing } from "lit";
import { guard } from "lit/directives/guard.js";
import { repeat } from "lit/directives/repeat.js";
import type { ChartControls } from "./chart";
import type { LivePrint, PrintView } from "./live-print";
import { printChart } from "./print-chart";
import type { Channel, PrintSelection } from "./print-data";
import { channelName, printSummary, printTitle } from "./print-summary";
import "./print-view.css";

type Plot = Omit<ChartControls, "name">;

function message(view: Exclude<PrintView, { status: "ready" }>) {
  switch (view.status) {
    case "idle":
      return "No active print. Choose a device range to see earlier readings.";
    case "choose":
      return view.print.channels.length
        ? "Select an available reading for this print."
        : "No eligible readings for this print.";
    case "signed-out":
    case "denied":
      return "You no longer have access to these readings.";
    case "changed":
      return "The print or its source changed. Refresh to see the current readings.";
    case "not-installed":
      return "Printers is not installed.";
    case "failed":
      return "Could not load readings. This does not mean the print has no data.";
    case "budget":
      return "This print has too many readings to show together. Choose a shorter device range.";
    case "loading":
      return "Loading print readings…";
    default: {
      const unhandled: never = view;
      return unhandled;
    }
  }
}

export function printContent(view: PrintView, live: LivePrint, paused: boolean, plot: Plot) {
  const print = "print" in view ? view.print : undefined;
  const current = "channel" in view ? view.channel : undefined;
  return html`<section aria-label="This print" class="printers-history-print" data-job=${print?.job_id ?? nothing}>
    ${print ? printTitle(print, paused) : nothing}
    ${print ? channelButtons(print, current, (channel) => live.choose(print, channel)) : nothing}
    ${view.status === "ready" ? results(view, live, plot) : notice(view, live)}
  </section>`;
}

export function channelButtons(
  print: PrintSelection,
  current: Channel | undefined,
  choose: (channel: Channel) => void,
) {
  if (!print.channels.length) return nothing;
  return html`<div role="group" aria-label="Reading" class="printers-history-options">
        ${repeat(
          print.channels,
          (c) => `${c.capability}:${c.id}`,
          (channel) => html`
          <button type="button" class="chip" data-focus=${`${channel.capability}:${channel.id}`} aria-pressed=${channel === current}
            @click=${() => choose(channel)}>${channelName(channel, print.channels)}</button>`,
        )}
    </div>`;
}

function notice(view: Exclude<PrintView, { status: "ready" }>, live: LivePrint) {
  const retry = view.status === "changed" || view.status === "failed";
  const denied = view.status === "denied" || view.status === "signed-out";
  return html`
      <p class="printers-history-note" role=${denied || retry || view.status === "budget" ? "alert" : "status"}
        tabindex="-1">${message(view)}</p>
      ${retry ? html`<button type="button" data-action="secondary" @click=${live.retry}>Try again</button>` : nothing}
    `;
}

function results(view: Extract<PrintView, { status: "ready" }>, live: LivePrint, plot: Plot) {
  const { graph, print, channel } = view;
  const name = channelName(channel, print.channels);
  // Age ticks should not re-project hundreds of points or change the table scroll position.
  const chart = guard([graph, name, live.table, plot.width, plot.pointer], () =>
    printChart({ ...plot, graph, name, table: live.table }),
  );
  const hasData = graph.points.length > 0 || graph.gaps.length > 0;
  return html`
    ${hasData ? (live.table ? chart : html`<div class="printers-history-chart">${chart}</div>`) : nothing}
    ${printSummary(graph, name, view.age)}
    ${hasData ? html`<button type="button" class="chip" @click=${live.toggle}>${live.table ? "Chart" : "Table"}</button>` : nothing}
  `;
}
