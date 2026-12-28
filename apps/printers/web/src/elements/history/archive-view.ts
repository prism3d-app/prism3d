import { html, nothing } from "lit";
import { guard } from "lit/directives/guard.js";
import { type ArchivePage, archivePage } from "./archive-series";
import type { ChartControls } from "./chart";
import { printChart } from "./print-chart";
import { printSummary } from "./print-summary";
import type { Archive } from "./recorded-data";

export { archivePages } from "./archive-series";

function scope(graph: ArchivePage) {
  const { offset, total, points, gaps } = graph;
  const count = points.length + gaps.length;
  if (total === count && !graph.partial) return nothing;
  return html`<p class="printers-history-note">
    ${total > count ? `Rows ${offset + 1}–${offset + count} of ${total} · ` : nothing}
    ${graph.partial ? "Summary: captured readings only" : "Summary: entire recording"}
  </p>`;
}

export function archiveView(archive: Archive, controls: ChartControls, table: boolean, page = 0) {
  if (archive.state !== "verified" && archive.state !== "verified_partial") return nothing;
  const graph = archivePage(archive, page);
  if (!graph) {
    if (page !== 0) return nothing;
    return html`<p class="printers-history-note" role="status">${controls.name} · No readings in this interval.</p>`;
  }
  const chart = printChart({ ...controls, graph, table });
  return html`
    ${table ? chart : html`<div class="printers-history-chart">${chart}</div>`}
    ${guard([graph, controls.name], () => html`${scope(graph)}${printSummary(graph, controls.name)}`)}
  `;
}
