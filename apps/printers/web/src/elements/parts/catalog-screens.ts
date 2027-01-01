import type { CatalogPart } from "@prism3d/shared/hardware-catalog";
import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { catalogFit, catalogKind, catalogTitle, partKinds, sizeName } from "./catalog-facts";
import { catalogFeedback, catalogSizeInput, onCatalogSubmit, stockInputs } from "./catalog-form";
import type { IndividualPart } from "./individual-api";
import { heading } from "./presentation";

function panel(title: string, body: TemplateResult) {
  return html`<section class="printers-parts-card printers-parts-move" aria-label=${title}>
    <h2 class="printers-parts-title">${title}</h2>
    ${body}
  </section>`;
}

function choice(label: string, hint: string, choose: () => void) {
  return html`<li><button type="button" class="printers-parts-row printers-parts-individual-row" @click=${choose}>
    <span class="printers-parts-item-label">
      <span class="printers-parts-name">${label}</span>
      <span class="printers-parts-hint">${hint}</span>
    </span>
    <span class="printers-parts-arrow" aria-hidden="true">›</span>
  </button></li>`;
}

function backButton(label: string, back: () => void, disabled = false) {
  return html`<button type="button" data-action="secondary" ?disabled=${disabled} @click=${back}>${label}</button>`;
}

export function chooseWhatToAdd(catalog: () => void, supply: () => void, cancel: () => void) {
  return html`${heading("Add to Parts & supplies", { label: "Parts & supplies", go: cancel, disabled: false })}
    ${panel(
      "What are you adding?",
      html`
      <p class="printers-parts-muted">Parts are tracked one by one. Supplies are counted.</p>
      <ul class="printers-parts-list" role="list">
        ${choice("A part from the catalog", "Nozzles, plates, hotends and more, with their size and fit filled in", catalog)}
        ${choice("A supply", "Grease, filters, wipes and other things you count", supply)}
      </ul>
      ${backButton("Cancel", cancel)}
    `,
    )}
  `;
}

const pageSize = 12;

interface SearchProps {
  readonly query: string;
  readonly results: readonly CatalogPart[];
  readonly expanded: boolean;
  readonly part: IndividualPart | undefined;
  readonly find: (value: string) => void;
  readonly pick: (result: CatalogPart) => void;
  readonly showAll: () => void;
  readonly back: () => void;
  readonly cancel: () => void;
}

function caption(part: CatalogPart) {
  return [partKinds[catalogKind(part)], [...new Set(part.sizes.map(sizeName))].join(", "), catalogFit(part).join(", ")]
    .filter(Boolean)
    .join(" · ");
}

export function catalogSearch({ query, results, expanded, part, find, pick, showAll, back, cancel }: SearchProps) {
  const title = part ? "Link to a catalog entry" : "Search the catalog";
  return html`${heading(part?.details.name ?? "Add a part", {
    label: part ? "Back to the part" : "Parts & supplies",
    go: cancel,
    disabled: false,
  })}
    ${panel(
      title,
      html`
      <p class="printers-parts-muted">${
        part
          ? "The part keeps its name, place, wear and history. Hardware details come from the catalog."
          : "Enter the brand, the kind of part or its size."
      }</p>
      <label data-field>Search the catalog
        <input type="search" data-catalog-search .value=${query} @input=${(event: Event) => {
          if (event.currentTarget instanceof HTMLInputElement) find(event.currentTarget.value);
        }} />
      </label>
      ${searchResults(results, expanded, pick, showAll)}
      <div class="printers-parts-actions">
        ${backButton("Back", back)}
        ${part ? backButton("Keep it as a custom part", cancel) : nothing}
      </div>
    `,
    )}
  `;
}

function searchResults(
  results: readonly CatalogPart[],
  expanded: boolean,
  pick: SearchProps["pick"],
  showAll: SearchProps["showAll"],
) {
  if (!results.length) return html`<p role="status">No catalog parts match. Try another brand, kind or size.</p>`;
  const shown = expanded ? results : results.slice(0, pageSize);
  return html`<ul class="printers-parts-list" role="list" aria-label="Catalog results">
      ${repeat(
        shown,
        ({ id }) => id,
        (result) => choice(catalogTitle(result), caption(result), () => pick(result)),
      )}
    </ul>
    ${
      shown.length < results.length
        ? html`<button type="button" data-action="secondary" @click=${showAll}>Show all ${results.length} matches</button>`
        : nothing
    }`;
}

interface SaveProps {
  readonly part: IndividualPart | undefined;
  readonly saving: boolean;
  readonly blocked: boolean;
  readonly error: string | undefined;
  readonly back: () => void;
  readonly cancel: () => void;
}

export function catalogSelection(
  entry: CatalogPart,
  shelves: readonly string[],
  { part, saving, blocked, error, back, cancel }: SaveProps,
  submit: (data: FormData) => void,
) {
  const title = part ? "Link to a catalog entry" : "Size and purchase";
  return html`${heading(part?.details.name ?? "Add a part", {
    label: part ? "Back to the part" : "Parts & supplies",
    go: cancel,
    disabled: saving,
  })}
    ${panel(
      title,
      html`
      <div class="printers-parts-movement">
        <strong>${catalogTitle(entry)}</strong><span class="printers-parts-hint">${caption(entry)}</span>
      </div>
      <form aria-label=${title} @submit=${onCatalogSubmit(submit)}>
        <fieldset class="printers-parts-fields" ?disabled=${saving || blocked}>
          ${catalogSizeInput(entry)}
          ${part ? nothing : stockInputs(shelves)}
        </fieldset>
        <p class="printers-parts-hint">Fit, limits and flow come from the catalog.</p>
        ${catalogFeedback(error)}
        <div class="printers-parts-actions printers-parts-catalog-actions">
          ${backButton("Back", back, saving)}
          ${backButton("Cancel", cancel, saving)}
          <button type="submit" data-action="primary" ?disabled=${saving || blocked}>
            ${saving ? "Saving…" : part ? "Link part" : "Add part"}
          </button>
        </div>
      </form>
    `,
    )}
  `;
}

export function confirmUnlink(
  part: IndividualPart,
  { saving, blocked, error, cancel }: Omit<SaveProps, "part" | "back">,
  unlink: () => void,
) {
  return html`${heading(part.details.name, { label: "Back to the part", go: cancel, disabled: saving })}
    ${panel(
      "Unlink from the catalog?",
      html`
      <p>The part keeps its name, place and history. Catalog details will no longer be shown.</p>
      ${catalogFeedback(error)}
      <div class="printers-parts-actions">
        ${backButton("Cancel", cancel, saving)}
        <button type="button" data-action="primary" ?disabled=${saving || blocked} @click=${unlink}>
          ${saving ? "Saving…" : "Unlink part"}
        </button>
      </div>
    `,
    )}
  `;
}
