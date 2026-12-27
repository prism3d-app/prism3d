import type { ReadValue } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { isGone, readValue } from "../data/query";
import { catalogAddress } from "../data/remembered-search";
import { link } from "../link";
import { banner } from "../ui";

export function missingDetail(record: "Color" | "Filament", id: string, read: ReadValue<unknown> | undefined) {
  const { value, error } = readValue(read);
  const missing = !id || value === "missing";
  const scope = `filament-${record.toLowerCase()}-detail`;
  return html`
    ${link(catalogAddress(), "← Catalog")}
    ${error ? banner(error, "catalog_unread") : nothing}
    ${
      missing
        ? html`<div class="empty" ?data-missing=${!id || isGone(read)}>
      <h1 class=${`${scope}-page-title`} tabindex="-1">${record} not found</h1>
      <p>The catalog has no ${record.toLowerCase()} at this address.</p>
    </div>`
        : nothing
    }
    ${!missing && !error ? html`<p class="quiet" role="status" aria-live="polite">Loading…</p>` : nothing}`;
}
