import { html, nothing } from "lit";
import { clockAt, duration } from "../../fleet-data/card-text";
import type { ArchivePage } from "./archive-series";
import type { DisplayGap } from "./chart-data";
import { gapLabel, hasTargets, printTime, spansDays } from "./print-chart";
import type { Channel, PrintGraph, PrintSelection } from "./print-data";

type Readings = PrintGraph | ArchivePage;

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

function resolution(graph: Readings) {
  if (!graph.points.length) return nothing;
  if ("resolution_seconds" in graph && graph.resolution_seconds !== null)
    return `Summaries up to ${span(graph.resolution_seconds)}`;
  return graph.points.some((p) => "stats" in p) ? "Downsampled for display" : "Captured detail";
}

function value(n: number, graph: Readings) {
  return `${Number(n.toFixed(1))}${graph.unit === "percent" ? "%" : " °C"}`;
}

function metric(label: string, n: number, graph: Readings) {
  return html`<div class="printers-history-metric">
    <dt>${label}</dt><dd class="printers-history-amount">${value(n, graph)}</dd>
  </div>`;
}

function latestReading(graph: Readings) {
  const { latest } = graph;
  if (!latest) return nothing;
  if (latest.quality === "unavailable")
    return html`<div><dt>Latest</dt><dd class="printers-history-amount">Unavailable</dd></div>`;
  return html`${metric(latest.quality === "estimated" ? "Estimate" : "Latest", latest.value, graph)}
    ${latest.target === null ? nothing : metric("Target", latest.target, graph)}`;
}

function interruptions(graph: Readings) {
  const gaps = "continuingGaps" in graph ? [...graph.continuingGaps, ...graph.gaps] : graph.gaps;
  // Archives have outage observations, not the channel outage intervals of a graph.
  const unavailable =
    "as_of" in graph ? [] : graph.points.filter((point) => "quality" in point && point.quality === "unavailable");
  if (!gaps.length && !unavailable.length) return nothing;
  const includeDate = spansDays(graph);
  return html`<ul class="printers-history-gaps" aria-label="Coverage gaps">
    ${gaps.map((gap) => gapNote(gap, includeDate))}
    ${unavailable.map(
      (sample) => html`<li data-quality="unavailable">
      ${gapLabel.outage} at ${printTime(sample.at, includeDate)}
    </li>`,
    )}
  </ul>`;
}

function gapNote(gap: DisplayGap, includeDate: boolean) {
  return html`<li data-gap=${gap.reason}>${gapLabel[gap.reason]} · ${printTime(gap.from, includeDate)}–${printTime(gap.to, includeDate)}</li>`;
}

function countNote(graph: Readings) {
  const { stats } = graph;
  const count = stats ? `${stats.count} measured ${stats.count === 1 ? "value" : "values"}` : "";
  const target = hasTargets(graph) ? "Dashed: target" : "";
  const note = [count, target].filter(Boolean).join(" · ");
  return note ? html`<p class="printers-history-note">${note}</p>` : nothing;
}

function coverage(graph: Readings) {
  const { gaps, points } = graph;
  const reduced = points.some((p) => "stats" in p);
  return html`<div class="printers-history-coverage" data-resolution=${reduced ? "reduced" : "raw"}>
    ${countNote(graph)}
    <div role="status" aria-atomic="true">
      ${resolution(graph)}
      ${interruptions(graph)}
      ${!points.length && !gaps.length ? "No readings yet." : nothing}
    </div>
  </div>`;
}

function timestamp(graph: Readings, age: number | null | undefined) {
  if (age === undefined || !("as_of" in graph)) {
    const paged = "total" in graph && graph.total > graph.points.length + graph.gaps.length;
    return graph.latest ? html` · Last ${printTime(graph.latest.at, paged || spansDays(graph))}` : nothing;
  }
  return html` · Updated ${time(graph.as_of)}${age === null ? nothing : ` · Last sample ${span(age)} ago`}`;
}

export function printSummary(graph: Readings, name: string, age?: number | null) {
  const { stats } = graph;
  return html`<div class="printers-history-summary">
    <p class="printers-history-note">${name}${timestamp(graph, age)}</p>
    <dl class="printers-history-metrics" aria-label=${`${name} readings`}>
      ${latestReading(graph)}
      ${stats ? html`${metric("Min", stats.min, graph)}${metric("Max", stats.max, graph)}${metric("Avg", stats.mean, graph)}` : nothing}
    </dl>
    ${coverage(graph)}
  </div>`;
}
