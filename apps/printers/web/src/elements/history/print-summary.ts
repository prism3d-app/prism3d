import { html, nothing } from "lit";
import { clockAt, duration } from "../../fleet-data/card-text";
import { gapLabel } from "./print-chart";
import type { Channel, Gap, PrintGraph, PrintSelection } from "./print-data";

export function channelName(channel: Channel, all: readonly Channel[]) {
  const name = channel.label || (channel.capability === "temperature" ? "Temperature" : "Fan");
  if (channel.label && all.filter((other) => other.label === name).length === 1) return name;
  return `${name} · ${channel.id.slice(-8)}`;
}

function time(at: string) {
  return html`<time datetime=${at}>${clockAt(Date.parse(at) / 1000)}</time>`;
}

export function printTitle(print: PrintSelection, paused: boolean) {
  return html`<div class="printers-history-context">
    <p class="printers-history-job">${print.printer_name || "Printer"} · ${print.name || "Untitled print"} ·
      <span title=${print.job_id}>Run ${print.job_id.slice(-8)}</span></p>
    <p class="printers-history-note">${paused ? "Paused" : "Printing"} · ${time(print.started_at)}–now</p>
    ${
      !print.recorded
        ? html`<p class="printers-history-note" data-qualification="provisional">
      This print hasn’t qualified for history yet. Live readings continue.
    </p>`
        : nothing
    }
  </div>`;
}

function span(seconds: number) {
  return seconds < 60 ? `${Math.floor(seconds)} s` : duration(seconds);
}

function resolution(graph: PrintGraph) {
  if (!graph.points.length) return nothing;
  if (graph.resolution_seconds !== null) return `Summaries up to ${span(graph.resolution_seconds)}`;
  return graph.points.some((p) => "stats" in p) ? "Downsampled for display" : "Captured detail";
}

function value(n: number, graph: PrintGraph) {
  return `${Number(n.toFixed(1))}${graph.unit === "percent" ? "%" : " °C"}`;
}

function metric(label: string, n: number, graph: PrintGraph) {
  return html`<div class="printers-history-metric">
    <dt>${label}</dt><dd class="printers-history-amount">${value(n, graph)}</dd>
  </div>`;
}

function latestReading(graph: PrintGraph) {
  const { latest } = graph;
  if (!latest) return nothing;
  if (latest.quality === "unavailable")
    return html`<div><dt>Latest</dt><dd class="printers-history-amount">Unavailable</dd></div>`;
  return html`${metric(latest.quality === "estimated" ? "Estimate" : "Latest", latest.value, graph)}
    ${latest.target === null ? nothing : metric("Target", latest.target, graph)}`;
}

function gapNote(gap: Gap) {
  return html`<li data-gap=${gap.reason}>${gapLabel[gap.reason]} · ${time(gap.from)}–${time(gap.to)}</li>`;
}

function coverage(graph: PrintGraph) {
  const { gaps, stats, points } = graph;
  const reduced = points.some((p) => "stats" in p);
  const targets = points.some((p) =>
    "last_target" in p ? p.last_target !== null : p.quality !== "unavailable" && p.target !== null,
  );
  return html`<div class="printers-history-coverage" data-resolution=${reduced ? "reduced" : "raw"}>
    ${stats ? html`<p class="printers-history-note">${stats.count} measured ${stats.count === 1 ? "value" : "values"}${targets ? " · Dashed: target" : ""}</p>` : nothing}
    <div role="status" aria-atomic="true">
      ${resolution(graph)}
      ${gaps.length ? html`<ul class="printers-history-gaps" aria-label="Coverage gaps">${gaps.map(gapNote)}</ul>` : nothing}
      ${!points.length && !gaps.length ? "No readings yet." : nothing}
    </div>
  </div>`;
}

export function printSummary(graph: PrintGraph, name: string, age: number | null) {
  const { stats } = graph;
  return html`<div class="printers-history-summary">
    <p class="printers-history-note">${name} · Updated ${time(graph.as_of)}${age === null ? nothing : ` · Last sample ${span(age)} ago`}</p>
    <dl class="printers-history-metrics" aria-label=${`${name} readings`}>
      ${latestReading(graph)}
      ${stats ? html`${metric("Min", stats.min, graph)}${metric("Max", stats.max, graph)}${metric("Avg", stats.mean, graph)}` : nothing}
    </dl>
    ${coverage(graph)}
  </div>`;
}
