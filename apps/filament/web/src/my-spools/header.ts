import { html, nothing } from "lit";
import { ADD_SPOOL } from "../add-spool/address";
import { catalogAddress } from "../data/remembered-search";
import { CUSTOM_SPOOL } from "../data/spool-details";
import { link } from "../link";

const IMPORT_SPOOLS = "/filament/import";
const ADD_FROM_INVOICE = "/filament/invoice";

export function inventoryHeader(narrow: boolean) {
  return html`<header class="filament-header spools-header filament-my-spools-heading">
    <div><h1 class="filament-my-spools-page-title" tabindex="-1">My spools</h1>
      ${
        narrow
          ? nothing
          : html`<p class="filament-my-spools-heading-note">Your spools, where they are, and how much is left.</p>`
      }
    </div>
    ${inventoryActions(narrow)}
  </header>`;
}

function inventoryActions(narrow: boolean) {
  return html`<div class="spools-actions filament-my-spools-actions">
    ${narrow ? nothing : link(IMPORT_SPOOLS, "Import spools", { className: "pill secondary" })}
    ${narrow ? nothing : link(ADD_FROM_INVOICE, "Add from invoice", { className: "pill secondary" })}
    ${link(ADD_SPOOL, narrow ? "+ Add" : "Add a spool", { className: "pill primary" })}
  </div>`;
}

export function firstRun(id: string) {
  return html`<section class="card spool-start filament-my-spools-start" aria-labelledby=${id}>
    <h2 class="filament-my-spools-start-title" id=${id}>Start your filament inventory</h2>
    <p>Add your first spool from the catalog, import a list you already keep, or add one by hand. You can set up
      shelves and dryers later in Places.</p>
    <div class="filament-my-spools-actions">
      ${link(catalogAddress(), "Browse catalog")}
      ${link(IMPORT_SPOOLS, "Import spools")}
      ${link(CUSTOM_SPOOL, "Add a custom spool")}
    </div>
  </section>`;
}
