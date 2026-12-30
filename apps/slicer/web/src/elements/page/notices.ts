import { html, nothing } from "lit";
import type { Notice } from "../../open/worker-side";

export function partCount(count: number) {
  return count === 1 ? "1 part" : `${count} parts`;
}

function part(row: Extract<Notice, { kind: "step-gaps" | "step-shape" }>) {
  return html`<bdi>${row.name ?? `Part ${row.number}`}</bdi>${row.count > 1 ? ` (${row.count})` : nothing}`;
}

function stepShape(row: Extract<Notice, { kind: "step-gaps" | "step-shape" }>) {
  const possessive = row.count === 1 ? "its" : "their";
  if (row.kind === "step-gaps") {
    return html`Note · ${partCount(row.count)} ${row.count === 1 ? "has" : "have"} small gaps in
      ${possessive} surface. ${part(row)}`;
  }
  return html`
    ${partCount(row.count)} may be missing some of ${possessive} shape. Check
    ${row.count === 1 ? "it" : "them"} before printing.
    <p class="slicer-page-caption">Warning · ${part(row)}</p>`;
}

function description(row: Notice) {
  switch (row.kind) {
    case "step-shape":
    case "step-gaps":
      return stepShape(row);
    case "step":
      return html`Note · ${row.count === 1 ? "1 loose surface was" : `${row.count} loose surfaces were`} left out.
        ${row.name}`;
    case "step-lines":
      return html`<span class="slicer-page-caption">Lines and points were left out.</span>`;
    case "settings":
      return html`Couldn’t read ${row.key ?? "settings"} in <bdi>${row.path}</bdi>.`;
    case "layout":
      return `Check placement on ${row.plates.length === 1 ? "plate" : "plates"} ${row.plates.join(", ")}. The layout couldn’t be verified.`;
    case "feature":
      return `Unsupported feature in ${row.path}: ${row.feature}.`;
    case "modifier":
      return `Couldn’t read modifier settings${row.object === null ? "" : ` for object ${row.object}`}.`;
    case "paint":
      return `Object ${row.object} in ${row.path}: couldn’t read ${row.attribute} on ${row.count} ${row.count === 1 ? "face" : "faces"}.`;
    case "collapsed": {
      const message = `${row.count === 1 ? "1 collapsed triangle was" : `${row.count} collapsed triangles were`} left out.`;
      return "path" in row ? html`Object ${row.object} in <bdi>${row.path}</bdi>: ${message}` : message;
    }
    case "stl-attributes":
      return "STL triangle attributes were left out.";
    default:
      return row satisfies never;
  }
}

function isNote({ kind }: Notice) {
  return kind === "step-gaps" || kind === "step" || kind === "step-lines";
}

export type Group = "warnings" | "notes";

export function notices(rows: readonly Notice[], dismissed: ReadonlySet<Group>, dismiss: (group: Group) => void) {
  return (["warnings", "notes"] as const).map((group) => {
    const warning = group === "warnings";
    const entries = rows.filter((row) => isNote(row) !== warning);
    if (dismissed.has(group) || !entries.length) return nothing;
    return html`
      <section class="slicer-page-notice" role=${warning ? "alert" : "status"} data-group=${group}>
        <div class="slicer-page-lines">
          ${entries.map((row) => html`<div data-notice=${row.kind}>${description(row)}</div>`)}
        </div>
        <button type="button" data-action="text" aria-label="Dismiss ${group}" @click=${() => dismiss(group)}>
          Dismiss
        </button>
      </section>`;
  });
}
