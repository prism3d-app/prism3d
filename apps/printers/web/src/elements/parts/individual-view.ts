import { catalogParts } from "@prism3d/shared/hardware-catalog";
import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { Model } from "../../fleet-data/parts-wire";
import { catalogFacts, catalogFit, catalogTitle, reference } from "./catalog-facts";
import type { IndividualDetail, IndividualPart, ListedPart, Place, PrinterOption } from "./individual-api";
import { partKinds } from "./part-kinds";
import { fitLabel } from "./presentation";
import { type WearActions, wearCard, wearChanges, wearSummary } from "./wear-view";

export function placeLabel(place: Place, printers: readonly PrinterOption[]): string {
  switch (place.kind) {
    case "holding":
      return "Holding";
    case "shelf":
      return place.name;
    case "retired":
      return "Retired";
    case "printer":
      return `${printers.find(({ id }) => id === place.printer_id)?.name ?? "Printer"} · ${place.position}`;
  }
}

export function samePlace(left: Place, right: Place) {
  if (left.kind === "shelf" && right.kind === "shelf") return left.name === right.name;
  if (left.kind === "printer" && right.kind === "printer") {
    return left.printer_id === right.printer_id && left.position === right.position;
  }
  return left.kind === right.kind;
}

export function lastShelf(detail: IndividualDetail) {
  return detail.history.find(
    ({ destination, catalog_change, wear_change }) => !catalog_change && !wear_change && destination.kind === "shelf",
  )?.destination;
}

export function refersToPrinter(parts: readonly IndividualPart[], detail: IndividualDetail | undefined) {
  return (
    parts.some(({ place }) => place.kind === "printer") ||
    (detail?.history.some(
      ({ destination, previous_place }) => destination.kind === "printer" || previous_place?.kind === "printer",
    ) ??
      false)
  );
}

export function individualList(
  parts: readonly ListedPart[],
  printers: readonly PrinterOption[],
  models: readonly Model[],
  open: (id: string) => void,
  label = "Individual parts",
) {
  return html`<section class="printers-parts-card" aria-label=${label}>
    ${label === "Worn parts" ? html`<h2 class="printers-parts-title">${label}</h2>` : nothing}
    ${
      parts.length
        ? html`<ul class="printers-parts-list" role="list">
          ${repeat(
            parts,
            ({ id }) => id,
            ({ id, details, place, wear, worn }) => html`<li>
              <button type="button" class="printers-parts-row printers-parts-individual-row printers-parts-wear-row" data-part=${id} @click=${() => open(id)}>
                <span class="printers-parts-item-label">
                  <span class="printers-parts-name">${details.name}</span>
                  <span class="printers-parts-hint">${placeLabel(place, printers)}${details.code ? ` · ${details.code}` : ""}${fitSummary(
                    details,
                    models,
                  )}</span>
                </span>
                ${wearSummary(details.kind, wear, worn)}
                <span class="printers-parts-arrow" aria-hidden="true">›</span>
              </button>
            </li>`,
          )}
        </ul>`
        : html`<h2 class="printers-parts-title">No parts yet</h2>
          <p class="printers-parts-muted">Individual parts appear here. To see counted supplies, choose Supplies.</p>`
    }
  </section>`;
}

function fitSummary(details: IndividualPart["details"], models: readonly Model[]) {
  const { part, size } = reference(details);
  if (part) {
    const fit = catalogFit(part, size);
    return fit.length ? ` · Fits: ${fit.join(", ")}` : "";
  }
  return details.catalog_entry || details.fit.kind === "unknown" ? "" : ` · Fits: ${fitLabel(details.fit, models)}`;
}

type Fact = readonly [label: string, value: string | null | undefined];

function facts(
  title: string,
  rows: readonly Fact[],
  empty?: string,
  action: TemplateResult | typeof nothing = nothing,
) {
  const shown = rows.filter(([, value]) => value);
  return html`<section class="printers-parts-card" aria-label=${title}>
    <h2 class="printers-parts-title">${title}</h2>
    ${
      shown.length
        ? html`<dl class="printers-parts-facts">
            ${shown.map(
              ([label, value]) => html`
              <dt class="printers-parts-fact-label">${label}</dt>
              <dd class="printers-parts-fact-value">${value}</dd>
            `,
            )}
          </dl>`
        : html`<p class="printers-parts-muted">${empty}</p>`
    }${action}
  </section>`;
}

type History = IndividualDetail["history"][number];

export function partAuthors(detail: IndividualDetail | undefined) {
  return [
    ...new Set(detail?.history.flatMap(({ actor }) => (actor.kind === "person" ? [actor.profile_id] : []))),
  ].sort();
}

function historyLabel(entry: History, printers: readonly PrinterOption[]) {
  if (entry.wear_change?.kind === "marked_worn") return "Marked as worn";
  if (entry.wear_change?.kind === "corrected") return "Corrected wear totals";
  const change = entry.catalog_change;
  if (change?.kind === "linked") {
    const part = catalogParts.get(change.catalog_entry);
    return `Linked to ${part ? catalogTitle(part) : change.catalog_entry}`;
  }
  if (change?.kind === "unlinked") return "Unlinked from the catalog";
  if (entry.previous_place === null) return `Added · ${placeLabel(entry.destination, printers)}`;
  if (entry.destination.kind === "retired") return "Retired";
  return `${placeLabel(entry.previous_place, printers)} → ${placeLabel(entry.destination, printers)}`;
}

export function partNotice(feedback: { readonly text: string; readonly error: boolean } | undefined) {
  if (!feedback) return nothing;
  const { text, error } = feedback;
  return error
    ? html`<p class="banner" role="alert">${text}</p>`
    : html`<p class="printers-parts-receipt" role="status">${text}</p>`;
}

function partDetails(details: IndividualPart["details"], models: readonly Model[], changeCatalog?: () => void) {
  const { part, size } = reference(details);
  const rows: Fact[] = [["Kind", partKinds[details.kind].label]];
  if (part) {
    rows.push(...catalogFacts(part, size), ["From", `Hardware catalog · ${catalogTitle(part)}`]);
  } else if (details.catalog_entry) {
    rows.push(["From", "Catalog entry unavailable in this release"]);
  } else {
    rows.push(["Fits", fitLabel(details.fit, models)], ["From", "Custom part"]);
  }
  return facts(
    "Details",
    rows,
    undefined,
    changeCatalog
      ? html`<div class="printers-parts-actions">
        <button type="button" data-action="text" @click=${changeCatalog}>
          ${details.catalog_entry ? "Unlink" : "Link to the catalog"}
        </button>
      </div>`
      : nothing,
  );
}

function eventDate(entry: History, addedOn: string | null) {
  const recorded = entry.logged_at.slice(0, 10);
  return entry.previous_place === null && addedOn && addedOn !== recorded
    ? `${addedOn} · Recorded ${recorded}`
    : recorded;
}

export function individualCards(
  { part: { details, place, worn }, history, wear }: IndividualDetail,
  printers: readonly PrinterOption[],
  models: readonly Model[],
  author: (entry: History["actor"]) => string,
  move: (() => void) | undefined,
  changeCatalog: (() => void) | undefined,
  wearActions: WearActions | undefined,
) {
  const latest = history.find(({ catalog_change, wear_change }) => !catalog_change && !wear_change);
  const purchase = details.purchase;
  return html`<div class="printers-parts-detail-layout">
    <div class="printers-parts-detail-main">
      <section class="printers-parts-card" aria-label="Where it is">
        <h2 class="printers-parts-title">Where it is</h2>
        <div class="printers-parts-movement">
          <strong>${placeLabel(place, printers)}</strong>
          ${
            latest
              ? html`<span class="printers-parts-hint">Since ${eventDate(latest, details.added_on)} · ${author(latest.actor)}</span>`
              : nothing
          }
        </div>
        ${
          move
            ? html`<div class="printers-parts-actions">
              <button type="button" data-action="secondary" @click=${move}>Move</button>
            </div>`
            : nothing
        }
      </section>
      ${wearCard(details.kind, wear, worn, wearActions)}
      ${facts("Upkeep", [], "No upkeep tasks yet.")}
      <section class="printers-parts-card" aria-label="History">
        <h2 class="printers-parts-title">History</h2>
        <ul class="printers-parts-list" role="list">
          ${repeat(
            history,
            ({ part_revision }) => part_revision,
            (entry) => html`<li class="printers-parts-movement">
              <span>${historyLabel(entry, printers)}</span>
              ${
                entry.wear_change?.kind === "corrected"
                  ? html`<span class="printers-parts-hint">${wearChanges(details.kind, entry.wear_change.previous, entry.wear_change.totals)}</span>`
                  : nothing
              }
              <span class="printers-parts-hint">${eventDate(entry, details.added_on)} · ${author(entry.actor)}</span>
            </li>`,
          )}
        </ul>
      </section>
    </div>
    <div class="printers-parts-detail-main">
      ${partDetails(details, models, changeCatalog)}
      ${facts(
        "Purchase",
        [
          ["Purchased from", purchase?.seller ?? (details.code && !purchase ? "Not recorded" : null)],
          ["Order", purchase?.order_number],
          ["Paid", purchase?.price ? `${purchase.price.currency} ${purchase.price.amount}` : null],
          ["Bought", purchase?.bought_on],
          ["Code", details.code],
        ],
        "No purchase details recorded.",
      )}
    </div>
  </div>`;
}
