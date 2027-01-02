import type { CatalogPart } from "@prism3d/shared/hardware-catalog";
import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { catalogFit, catalogKind, catalogTitle, sizeName } from "./catalog-facts";
import { catalogSizeInput } from "./catalog-form";
import type { IndividualPart } from "./individual-api";
import { intakeFeedback, onIntakeSubmit, stockInputs } from "./part-intake-fields";
import { partKinds } from "./part-kinds";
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

interface IntakeChoices {
  readonly catalog: () => void;
  readonly custom: () => void;
  readonly supply: () => void;
  readonly cancel: () => void;
}

export function chooseWhatToAdd({ catalog, custom, supply, cancel }: IntakeChoices) {
  return html`${heading("Add to Parts & supplies", { label: "Parts & supplies", go: cancel, disabled: false })}
    ${panel(
      "What are you adding?",
      html`
      <p class="printers-parts-muted">Parts are tracked one by one. Supplies are counted.</p>
      <ul class="printers-parts-list" role="list">
        ${choice("A part from the catalog", "Nozzles, plates, hotends and more, with their size and fit filled in", catalog)}
        ${choice("A custom part", "For a part the catalog doesn’t have", custom)}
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
  readonly chips: TemplateResult | undefined;
  readonly expanded: boolean;
  readonly part: IndividualPart | undefined;
  readonly find: (value: string) => void;
  readonly pick: (result: CatalogPart) => void;
  readonly showAll: () => void;
  readonly back: () => void;
  readonly cancel: () => void;
  readonly custom: () => void;
}

function caption(part: CatalogPart) {
  return [
    partKinds[catalogKind(part)].label,
    [...new Set(part.sizes.map(sizeName))].join(", "),
    catalogFit(part).join(", "),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function catalogSearch({
  query,
  results,
  chips,
  expanded,
  part,
  find,
  pick,
  showAll,
  back,
  cancel,
  custom,
}: SearchProps) {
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
      <label class="text-field">Search the catalog
        <input type="search" data-catalog-search .value=${query} @input=${(event: Event) => {
          if (event.currentTarget instanceof HTMLInputElement) find(event.currentTarget.value);
        }} />
      </label>
      ${chips ?? nothing}
      ${searchStatus(results.length, chips !== undefined)}
      ${results.length ? searchResults(results, expanded, pick, showAll) : nothing}
      <ul class="printers-parts-list" role="list">
        ${
          part
            ? choice("Keep it as a custom part", "Nothing changes", cancel)
            : choice("It isn’t listed", "Add a custom part", custom)
        }
      </ul>
      <div class="printers-parts-actions">
        ${backButton("Back", back)}
      </div>
    `,
    )}
  `;
}

function searchStatus(count: number, showCount: boolean) {
  if (!showCount && count) return nothing;
  return html`<div role="status" class="printers-parts-hint">
    ${showCount ? html`<p>${count} ${count === 1 ? "part" : "parts"}</p>` : nothing}
    ${count ? nothing : html`<p>No catalog parts match. Try another brand, kind or size.</p>`}
  </div>`;
}

function searchResults(
  results: readonly CatalogPart[],
  expanded: boolean,
  pick: SearchProps["pick"],
  showAll: SearchProps["showAll"],
) {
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

function catalogStock(shelves: readonly string[]) {
  return html`${stockInputs(shelves)}
    <label data-field>Bought on (optional)<input name="date" type="date" /></label>`;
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
      <form aria-label=${title} @submit=${onIntakeSubmit(submit)}>
        <fieldset class="printers-parts-fields" ?disabled=${saving || blocked}>
          ${catalogSizeInput(entry)}
          ${part ? nothing : catalogStock(shelves)}
        </fieldset>
        <p class="printers-parts-hint">Fit, limits and flow come from the catalog.</p>
        ${intakeFeedback(error)}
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
      ${intakeFeedback(error)}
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
