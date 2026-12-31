import { html, nothing } from "lit";
import type { Item } from "../../open/worker-side";
import { partName } from "./part-dialogs";

export function partRow(item: Item, controls: ReturnType<typeof html> | typeof nothing) {
  return html`
    <li class="slicer-page-part">
      <span aria-hidden="true">○</span>
      <bdi>${partName(item)}</bdi>
      ${item.printable ? nothing : html`<span class="slicer-page-caption">Not printable</span>`}
      ${
        item.warning
          ? html`
        <svg class="slicer-page-mark" role="img" aria-label="Warning" viewBox="0 0 16 16" width="16" height="16"
          fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="M8 1.5 15 14H1Z M8 6v3 M8 11.5v.1"></path>
        </svg>`
          : nothing
      }
      ${controls}
    </li>`;
}
