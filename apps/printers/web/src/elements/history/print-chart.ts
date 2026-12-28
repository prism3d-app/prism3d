import { html, nothing } from "lit";
import { guard } from "lit/directives/guard.js";
import { type ChartControls, chartPlot } from "./chart";
import { type DisplayGap, fractionalSeconds, type PrintDisplay, printHover, printSeries, timeline } from "./chart-data";
import type { PrintGraph, PrintPoint, Stats } from "./print-data";
import "./print-chart.css";

export const gapLabel: Readonly<Record<DisplayGap["reason"], string>> = {
  outage: "Channel unavailable",
  expired: "No longer kept",
  not_captured: "Capture off",
  unknown: "Coverage unknown",
  disabled: "Session capture off",
  capacity: "Session capture limit · missing times unknown",
  sampled: "Session sampled · some readings omitted",
  interrupted: "Session capture interrupted · coverage uncertain",
};

interface PrintChartView extends ChartControls {
  readonly graph: PrintDisplay;
  readonly table: boolean;
}

type Unit = PrintGraph["unit"];

function reading(value: number, unit: Unit) {
  return unit === "percent" ? `${value}%` : `${value} °C`;
}

/** Dates use the viewer's time zone, like the axis. Keep all the fractional
 * digits from the owner: Date alone would collapse readings in the same ms. */
function localTime(utc: string, includeDate: boolean) {
  const date = new Date(utc);
  const two = (n: number) => String(n).padStart(2, "0");
  const day = includeDate ? `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ` : "";
  const fraction = fractionalSeconds(utc);
  const seconds = date.getSeconds() || fraction ? `:${two(date.getSeconds())}${fraction}` : "";
  return `${day}${two(date.getHours())}:${two(date.getMinutes())}${seconds}`;
}

function hoverLabel(point: NonNullable<ReturnType<typeof printHover>>, unit: Unit, includeDate: boolean) {
  const { item, at, value } = point;
  const time =
    "at" in item
      ? localTime(item.at, includeDate)
      : `${localTime(item.from, includeDate)}–${localTime(item.to, includeDate)}`;
  const label = "quality" in item ? item.quality : "Mean";
  const target = "target" in item ? item.target : item.last_target;
  const setting = "target" in item ? "target" : "last target";
  const suffix = target === null ? "" : ` · ${setting} ${reading(target, unit)}`;
  return { at, value, time, reading: `${label} ${reading(value, unit)}${suffix}` };
}

function statistics(stats: Stats, unit: Unit) {
  return html`Mean <data value=${stats.mean}>${reading(stats.mean, unit)}</data>
    <br><data value=${stats.count}>${stats.count}</data> samples
    <br>Min <data value=${stats.min}>${reading(stats.min, unit)}</data>
    <br>Max <data value=${stats.max}>${reading(stats.max, unit)}</data>`;
}

interface Columns {
  readonly unit: Unit;
  readonly includeDate: boolean;
  readonly targets: boolean;
  readonly measuredOnly: boolean;
}

export function printTime(utc: string, includeDate: boolean) {
  return html`<time datetime=${utc}>${localTime(utc, includeDate)}</time>`;
}

export function spansDays({ from, to }: PrintDisplay) {
  return new Date(from).toDateString() !== new Date(to).toDateString();
}

function interval({ from, to }: Pick<PrintDisplay, "from" | "to">, { includeDate }: Columns) {
  return html`${printTime(from, includeDate)}–${printTime(to, includeDate)}`;
}

function targetCell(target: number | null, { targets, unit }: Columns, last: boolean) {
  if (!targets) return nothing;
  return html`<td class="printers-history-cell">${
    target === null
      ? "None"
      : html`${last ? "Last target " : nothing}<data value=${target}>${reading(target, unit)}</data>`
  }</td>`;
}

function pointRow(item: PrintPoint, columns: Columns) {
  if ("stats" in item) {
    return html`<tr data-quality="mean">
      <th class="printers-history-cell" scope="row">${interval(item, columns)}</th>
      <td class="printers-history-cell">${statistics(item.stats, columns.unit)}
        ${item.resolution_seconds === null ? nothing : html`<br>Resolution ${item.resolution_seconds} s`}</td>
      ${targetCell(item.last_target, columns, true)}
    </tr>`;
  }
  const at = printTime(item.at, columns.includeDate);
  if (item.quality === "unavailable") {
    return html`<tr data-quality=${item.quality}>
      <th class="printers-history-cell" scope="row">${at}</th>
      <td class="printers-history-cell" colspan=${columns.targets ? 2 : 1}>Unavailable</td>
    </tr>`;
  }
  return html`<tr data-quality=${item.quality}>
    <th class="printers-history-cell" scope="row">${at}</th>
    <td class="printers-history-cell">
      ${columns.measuredOnly ? nothing : item.quality === "measured" ? "Measured " : "Estimated "}
      <data value=${item.value}>${reading(item.value, columns.unit)}</data>
    </td>
    ${targetCell(item.target, columns, false)}
  </tr>`;
}

function needsBreak(previous: PrintPoint | DisplayGap | undefined) {
  return previous && !("reason" in previous) && !("quality" in previous && previous.quality === "unavailable");
}

function tableRow(item: PrintPoint | DisplayGap, columns: Columns, previous: PrintPoint | DisplayGap | undefined) {
  if ("reason" in item) {
    return html`<tr class="printers-history-interruption" data-gap=${item.reason}>
      <th class="printers-history-cell" scope="row">${interval(item, columns)}</th>
      <td class="printers-history-cell" colspan=${columns.targets ? 2 : 1}>${gapLabel[item.reason]}</td>
    </tr>`;
  }
  const before = "at" in item ? item.at : item.from;
  return html`${
    item.break_before && needsBreak(previous)
      ? html`<tr data-break-before>
    <th class="printers-history-cell" scope="row">${printTime(before, columns.includeDate)}</th>
    <td class="printers-history-cell" colspan=${columns.targets ? 2 : 1}>Break before this reading</td>
  </tr>`
      : nothing
  }${pointRow(item, columns)}`;
}

export function hasTargets(graph: PrintDisplay) {
  return graph.points.some((item) =>
    "stats" in item ? item.last_target !== null : "target" in item && item.target !== null,
  );
}

function tableView(
  { graph, name, table }: PrintChartView,
  { rows }: ReturnType<typeof timeline>,
  includeDate: boolean,
) {
  const targets = hasTargets(graph);
  const measuredOnly = graph.points.every((item) => "quality" in item && item.quality === "measured");
  const columns = { unit: graph.unit, includeDate, targets, measuredOnly };
  return html`<div class=${table ? "printers-history-print-table" : "printers-history-visually-hidden"} data-focus="samples"
      tabindex=${table ? "0" : nothing} role=${table ? "region" : nothing} aria-label=${table ? `${name} samples` : nothing}>
    <table class="printers-history-samples">
      <caption class="printers-history-visually-hidden">${name} history</caption>
      <thead><tr>
        <th class="printers-history-cell printers-history-column" scope="col">Time</th>
        <th class="printers-history-cell printers-history-column" scope="col">${measuredOnly ? "Measured" : "Reading"}</th>
        ${targets ? html`<th class="printers-history-cell printers-history-column" scope="col">Target</th>` : nothing}
      </tr></thead>
      <tbody>${rows.map(({ item }, index) => tableRow(item, columns, rows[index - 1]?.item))}</tbody>
    </table>
  </div>`;
}

export function printChart(view: PrintChartView) {
  const { graph, name, table } = view;
  const data = timeline(graph);
  const includeDate = spansDays(graph);
  // Pointer movement updates just the plot, not hundreds of accessible rows.
  const equivalent = guard([graph, name, table], () => tableView(view, data, includeDate));
  if (table) return html`${equivalent}`;
  const series = printSeries(data);
  const point = printHover(series, view.pointer);
  const plot = chartPlot(view, {
    ...series,
    kind: "print",
    unit: graph.unit === "percent" ? "%" : "°",
    hover: point && hoverLabel(point, graph.unit, includeDate),
  });
  return html`${plot}${equivalent}`;
}
