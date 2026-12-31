import { html, nothing } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import type { Item } from "../../open/worker-side";
import type { PartControls } from "./part-controls";
import { partName } from "./part-dialogs";

export function partRow(
  item: Item,
  plate: Parameters<PartControls["row"]>[0],
  controls: PartControls,
  review?: () => void,
  outside?: boolean,
) {
  return html`
    <li class="slicer-page-part" draggable=${Boolean(item.ref)} ?data-outside-volume=${outside}
      @dragstart=${(event: DragEvent) => controls.dragStart(plate, item, event)}
      @dragend=${controls.dragEnd}>
      ${controls.placement?.row(plate.id, item) ?? html`<span aria-hidden="true">○</span><bdi>${partName(item)}</bdi>`}
      ${item.printable ? nothing : html`<span class="slicer-page-caption">Not printable</span>`}
      ${outside ? html`<span class="slicer-page-outside" aria-label="Outside build volume">Outside</span>` : nothing}
      ${item.warning ? warningMark(item, controls, review) : nothing}
      ${controls.row(plate, item)}
    </li>`;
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
