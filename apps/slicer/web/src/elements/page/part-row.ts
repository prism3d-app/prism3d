import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { EditorPlateId } from "../../open/editor-document";
import type { PartRef } from "../../open/part-membership";
import { partKey } from "../../open/part-placements";
import type { Item } from "../../open/worker-side";
import type { PartControls } from "./part-controls";
import { partName } from "./part-dialogs";

type Plate = Parameters<PartControls["row"]>[0];

export function partRows(
  rows: readonly Item[],
  plate: Plate,
  controls: PartControls,
  locks: readonly PartRef[],
  review?: () => void,
) {
  const locked = new Set(locks.map(partKey));
  return repeat(
    rows,
    (row) => (row.ref ? partKey(row.ref) : row.index),
    (row) => partRow(row, plate, controls, review, !!row.ref && locked.has(partKey(row.ref))),
  );
}

export function partRow(item: Item, plate: Plate, controls: PartControls, review?: () => void, locked = false) {
  const lock = locked && item.ref ? `slicer-lock-${partKey(item.ref)}` : undefined;
  return html`
    <li class="slicer-page-part" draggable=${Boolean(item.ref)}
      @dragstart=${(event: DragEvent) => controls.dragStart(plate, item, event)}
      @dragend=${controls.dragEnd}>
      ${controls.placement?.row(plate.id, item, lock) ?? html`<span aria-hidden="true">○</span><bdi>${partName(item)}</bdi>`}
      ${lock ? html`<span class="slicer-page-caption" id=${lock}>Locked</span>` : nothing}
      ${item.printable ? nothing : html`<span class="slicer-page-caption">Not printable</span>`}
      ${item.warning ? warningMark(item, controls, review) : nothing}
      ${item.ref ? controls.row(plate, item, item.ref) : nothing}
    </li>`;
}

export function partLockBadge(count: number) {
  return count
    ? html`<span class="slicer-page-part-locks" role="status" aria-label="Part placement locks">
        ${count === 1 ? "Locked" : `${count} parts locked`}</span>`
    : nothing;
}

function warningMark(item: Item, controls: PartControls, review: (() => void) | undefined) {
  const source = item.ref?.source;
  const open = source ? controls.review(item, source) : review;
  const icon = html`<svg aria-hidden="true" viewBox="0 0 16 16" width="18" height="18"
      fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <path d="M8 1.5 15 14H1Z M8 6v3 M8 11.5v.1"></path>
    </svg>`;
  return open
    ? html`<button type="button" class="slicer-page-mark slicer-page-warning-trigger"
        aria-label=${`Review warnings for ${partName(item)}`} @click=${open}>${icon}</button>`
    : html`<span class="slicer-page-mark" role="img" aria-label="Warning">${icon}</span>`;
}

export function plateDropHandlers(parts: PartControls, plate: EditorPlateId) {
  return {
    over: (event: DragEvent) => parts.dragOver(plate, event),
    drop: (event: DragEvent) => parts.drop(plate, event),
  };
}
