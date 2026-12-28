import { html, nothing } from "lit";
import { type ChartControls, historyChart } from "./chart";
import { hasReading } from "./chart-data";
import type { History, HistoryUnit, HistoryView } from "./history-data";

export function deviceState(view: HistoryView) {
  return view.status === "ready" && !view.data.points.some(hasReading) ? "empty" : view.status;
}

export function deviceContent(view: HistoryView, name: string, unit: HistoryUnit, plot: Omit<ChartControls, "name">) {
  const { data } = view;
  const hasTargets = data?.points.some((point) => point.target !== null) ?? false;
  return html`${statusNote(deviceState(view))}
      <div class="printers-history-chart">
        ${data ? historyChart({ ...plot, history: data, hasTargets, unit, name }) : nothing}
      </div>
      ${hasTargets ? legend(name) : nothing}
      ${data?.stats ? historyStats(data.stats, unit) : nothing}`;
}

const notes = {
  loading: "Loading history…",
  empty: "No readings yet.",
  stale: "Could not refresh history. The readings shown may be out of date.",
  failed: "Could not read history.",
  "signed-out": "Sign in to see history.",
  "not-installed": "Printers is not installed.",
  unavailable: "Printer history is unavailable.",
};

function statusNote(state: HistoryView["status"] | "empty") {
  if (state === "ready" || state === "retained") return nothing;
  const alert = state === "stale" || state === "failed" || state === "unavailable";
  return html`<p class="printers-history-note" role=${alert ? "alert" : "status"}>${notes[state]}</p>`;
}

function legend(name: string) {
  return html`<ul class="printers-history-legend" aria-hidden="true">
    <li class="printers-history-legend-item"><i class="printers-history-legend-target"></i>Target</li>
    <li class="printers-history-legend-item"><i class="printers-history-legend-reading"></i>${name}</li>
  </ul>`;
}

function historyStats(stats: NonNullable<History["stats"]>, unit: HistoryUnit) {
  const values = [
    ["Now", stats.now],
    ["Avg", stats.avg],
    ["Min", stats.min],
    ["Max", stats.max],
  ] as const;
  return html`<dl class="printers-history-stats">
    ${values.map(
      ([name, value]) => html`
      <div class="printers-history-stat">
        <dt class="printers-history-stat-name">${name}</dt>
        <dd class="printers-history-stat-value">${Math.round(value)}${unit}</dd>
      </div>
    `,
    )}
  </dl>`;
}
