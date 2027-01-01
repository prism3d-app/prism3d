import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { Model } from "../../fleet-data/parts-wire";
import type { IndividualDetail, IndividualPart, Place, PrinterOption } from "./individual-api";
import { fitLabel } from "./presentation";

const kinds: Record<IndividualPart["details"]["kind"], string> = {
  nozzle: "Nozzle",
  plate: "Plate",
  hotend: "Hotend",
  toolhead: "Toolhead",
  extruder: "Extruder",
  material_system: "Material system",
  add_on: "Add-on",
};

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
  return detail.history.find(({ destination }) => destination.kind === "shelf")?.destination;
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
  parts: readonly IndividualPart[],
  printers: readonly PrinterOption[],
  models: readonly Model[],
  open: (id: string) => void,
) {
  return html`<section class="printers-parts-card" aria-label="Individual parts">
    ${
      parts.length
        ? html`<ul class="printers-parts-list" role="list">
          ${repeat(
            parts,
            ({ id }) => id,
            ({ id, details, place }) => html`<li>
              <button type="button" class="printers-parts-row printers-parts-individual-row" data-part=${id} @click=${() => open(id)}>
                <span class="printers-parts-item-label">
                  <span class="printers-parts-name">${details.name}</span>
                  <span class="printers-parts-hint">${placeLabel(place, printers)}${details.code ? ` · ${details.code}` : ""}${
                    details.fit.kind === "unknown" ? "" : ` · Fits: ${fitLabel(details.fit, models)}`
                  }</span>
                </span>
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

type Fact = readonly [label: string, value: string | null | undefined];

function facts(title: string, rows: readonly Fact[], empty?: string) {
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
    }
  </section>`;
}

type History = IndividualDetail["history"][number];

function historyLabel(entry: History, printers: readonly PrinterOption[]) {
  if (entry.previous_place === null) return `Added · ${placeLabel(entry.destination, printers)}`;
  if (entry.destination.kind === "retired") return "Retired";
  return `${placeLabel(entry.previous_place, printers)} → ${placeLabel(entry.destination, printers)}`;
}

export function individualCards(
  { part: { details, place }, history }: IndividualDetail,
  printers: readonly PrinterOption[],
  models: readonly Model[],
  author: (entry: History["actor"]) => string,
  move: (() => void) | undefined,
) {
  const [latest] = history;
  const purchase = details.purchase;
  return html`<div class="printers-parts-detail-layout">
    <div class="printers-parts-detail-main">
      <section class="printers-parts-card" aria-label="Where it is">
        <h2 class="printers-parts-title">Where it is</h2>
        <div class="printers-parts-movement">
          <strong>${placeLabel(place, printers)}</strong>
          ${
            latest
              ? html`<span class="printers-parts-hint">Since ${latest.logged_at.slice(0, 10)} · ${author(latest.actor)}</span>`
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
      ${facts("Wear", [], "No wear recorded.")}
      ${facts("Upkeep", [], "No upkeep tasks yet.")}
      <section class="printers-parts-card" aria-label="History">
        <h2 class="printers-parts-title">History</h2>
        <ul class="printers-parts-list" role="list">
          ${repeat(
            history,
            ({ part_revision }) => part_revision,
            (entry) => html`<li class="printers-parts-movement">
              <span>${historyLabel(entry, printers)}</span>
              <span class="printers-parts-hint">${entry.logged_at.slice(0, 10)} · ${author(entry.actor)}</span>
            </li>`,
          )}
        </ul>
      </section>
    </div>
    <div class="printers-parts-detail-main">
      ${facts("Details", [
        ["Kind", kinds[details.kind]],
        ["Fits", fitLabel(details.fit, models)],
        ["From", details.catalog_entry ? "Hardware catalog" : "Custom part"],
      ])}
      ${facts(
        "Purchase",
        [
          ["Purchased from", purchase?.seller],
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
