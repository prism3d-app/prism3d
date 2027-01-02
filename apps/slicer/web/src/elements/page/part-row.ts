import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { EditorPlateId } from "../../open/editor-document";
import type { PartRef } from "../../open/part-membership";
import { partKey } from "../../open/part-placements";
import type { Item } from "../../open/worker-side";
import { partCount } from "./notices";
import type { PartControls } from "./part-controls";
import { partName } from "./part-dialogs";

type Plate = Parameters<PartControls["row"]>[0];

export const plateNumber = (plate: Plate) => String(plate.number).padStart(2, "0");

export function plateRowHeading(plate: Plate, selected: boolean, select: () => void, status: unknown) {
  const number = plateNumber(plate);
  return html`<button type="button" class="slicer-page-plate" aria-pressed=${selected}
    aria-label=${plate.name ? `Plate ${number} ${plate.name}` : `Plate ${number}`}
    aria-describedby=${plate.locked ? `${plate.id}-lock` : nothing} @click=${select}>
    <span>${plate.name ? `${number}　${plate.name}` : `Plate ${number}`}</span>
    <span class="slicer-page-caption" id=${plate.locked ? `${plate.id}-lock` : nothing}>${plate.locked ? "Locked" : plate.items}</span>
    <span class="slicer-page-caption">${status}</span>
  </button>`;
}

export function plateStatus(
  plate: Plate | undefined,
  format: string,
  layStatus: string | undefined,
  orient: { readonly code: string; readonly text: string; readonly plate?: EditorPlateId } | undefined,
  extra: unknown,
) {
  const shown = orient && (!orient.plate || plate?.id === orient.plate) ? orient : undefined;
  return html`<footer class="slicer-page-status">
    ${
      plate
        ? html`<span class="slicer-page-current-plate">Plate ${plateNumber(plate)} ${plate.name ? ` / ${plate.name}` : nothing}</span>
      <span class="slicer-page-caption">${partCount(plate.items)}</span>`
        : nothing
    }
    <span class="slicer-page-caption slicer-page-lay-flat-status" aria-live="polite">${layStatus}</span>
    <span class="slicer-page-caption slicer-page-auto-orient-status" data-orient-result=${shown?.code ?? nothing} aria-live="polite">${shown?.text}</span>
    <span class="slicer-page-caption">${format.toUpperCase()} · This browser</span>${extra}
  </footer>`;
}

export function partRows(
  rows: readonly Item[],
  plate: Plate,
  controls: PartControls,
  locks: readonly PartRef[],
  {
    review,
    outside,
    materials,
  }: {
    readonly review?: (() => void) | undefined;
    readonly outside?: ReadonlySet<string> | undefined;
    readonly materials?: ((item: Item) => unknown) | undefined;
  } = {},
) {
  const locked = new Set(locks.map(partKey));
  return repeat(
    rows,
    (row) => (row.ref ? partKey(row.ref) : row.index),
    (row) => {
      const key = row.ref && partKey(row.ref);
      return partRow(
        row,
        plate,
        controls,
        review,
        key ? locked.has(key) : false,
        key ? outside?.has(key) : false,
        materials?.(row),
      );
    },
  );
}

export function platePartList({
  plate,
  rows,
  reading,
  more,
}: {
  plate: Plate;
  rows: unknown;
  reading: boolean;
  more?: (() => void) | undefined;
}) {
  return html`<ul class="slicer-page-parts" aria-label="Parts on plate ${plateNumber(plate)}" aria-busy=${reading}>
    ${rows}
  </ul>${more ? html`<button type="button" data-action="text" @click=${more}>Show more parts</button>` : nothing}`;
}

export function partRow(
  item: Item,
  plate: Plate,
  controls: PartControls,
  review?: () => void,
  locked = false,
  outside = false,
  material?: unknown,
) {
  const lock = locked && item.ref ? `slicer-lock-${partKey(item.ref)}` : undefined;
  return html`
    <li class="slicer-page-part" draggable=${Boolean(item.ref)} ?data-outside-volume=${outside}
      @dragstart=${(event: DragEvent) => controls.dragStart(plate, item, event)}
      @dragend=${controls.dragEnd}>
      ${controls.placement?.row(plate.id, item, lock) ?? html`<span aria-hidden="true">○</span><bdi>${partName(item)}</bdi>`}
      ${lock ? html`<span class="slicer-page-caption" id=${lock}>Locked</span>` : nothing}
      ${item.printable ? nothing : html`<span class="slicer-page-caption">Not printable</span>`}
      ${outside ? html`<span class="slicer-page-outside" aria-label="Outside build volume">Outside</span>` : nothing}
      ${item.warning ? warningMark(item, controls, review) : nothing}
      ${material}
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
