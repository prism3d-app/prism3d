import type { ReadValue } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { type ReadAnswer, readyData } from "../../fleet-data/parts";
import type * as Part from "../../fleet-data/parts-wire";
import type { Change } from "./api";

const title = "Parts & supplies";
const description = "Parts are tracked one by one. Supplies are counted.";

export function savedMessage(change: Change) {
  if (change.kind === "add") return `${change.draft.name} added.`;
  return change.kind === "edit" ? "Item updated." : "Count saved.";
}

export interface BackAction {
  readonly label: string;
  readonly go: () => void;
  readonly disabled: boolean;
}

export function heading(name = title, back?: BackAction) {
  return html`<header class="printers-parts-heading">
    <div class="printers-parts-caption">
      <p class="printers-parts-eyebrow">Printers${back ? " / Parts & supplies" : nothing}</p>
      <h1 tabindex="-1">${name}</h1>
      ${back ? nothing : html`<p class="printers-parts-muted">${description}</p>`}
    </div>
    ${
      back
        ? html`<button type="button" class="link" ?disabled=${back.disabled} @click=${back.go}>
            <span aria-hidden="true">‹</span> ${back.label}
          </button>`
        : nothing
    }
  </header>`;
}

export function readStatus<T>(read: ReadValue<ReadAnswer<T>> | undefined, noun: string, retry: () => void) {
  if (!read || read.status === "loading") return html`<p role="status">Loading ${noun}…</p>`;
  if (read.status === "failed") {
    return html`<div class="banner printers-parts-actions" role="alert" data-error="load_failed">
      ${read.data?.status === "ready" ? `Could not refresh ${noun}. Showing the last loaded data.` : `Could not load ${noun}.`}
      <button type="button" data-action="secondary" @click=${retry}>Try again</button>
    </div>`;
  }
  if (read.status === "ready" && read.data.status === "ready") return nothing;
  if (read.status === "ready" && read.data.status === "missing") {
    return html`<p class="banner" role="alert" data-error="missing">This ${noun} is no longer available.</p>`;
  }
  return html`<p class="banner" role="alert" data-error="no_access">Parts &amp; supplies is not available to this session.</p>`;
}

export function fitLabel(compatibility: Part.Details["compatibility"], models: readonly Part.Model[]) {
  switch (compatibility.kind) {
    case "unknown":
      return "Fit not recorded";
    case "universal":
      return "Any printer";
    case "models": {
      const names = new Map(models.map(({ id, name }) => [id, name]));
      return compatibility.models.map((id) => names.get(id) ?? "Unavailable model").join(", ");
    }
    default:
      return compatibility satisfies never;
  }
}

export function needsReorder(item: Part.Item) {
  return item.reorder_level !== null && item.on_hand <= item.reorder_level;
}

type OpenSupply = (id: Part.ItemId) => void;
type InventoryLabels = Pick<Part.Inventory, "models" | "categories">;

function emptyInventory(attention: boolean) {
  return attention
    ? html`<p class="printers-parts-muted" role="status" data-result="no_reorder">No items need reordering.</p>`
    : html`<h2 class="printers-parts-title">No items yet</h2>
        <p class="printers-parts-muted">A supply only needs a name and a count.</p>`;
}

export function inventoryList(
  items: readonly Part.Item[],
  labels: InventoryLabels,
  attention: boolean,
  open: OpenSupply,
) {
  return html`<section class="printers-parts-card" aria-label="Inventory">
      ${
        items.length
          ? html`<ul class="printers-parts-list" role="list">
              ${repeat(
                items,
                (item) => item.id,
                (item) => itemRow(item, labels, open),
              )}
            </ul>`
          : emptyInventory(attention)
      }
    </section>`;
}

function categoryName(item: Part.Item, categories: readonly Part.Category[]) {
  return categories.find(({ id }) => id === item.category)?.name;
}

function itemRow(item: Part.Item, { models, categories }: InventoryLabels, open: OpenSupply) {
  const caption = [categoryName(item, categories), fitLabel(item.compatibility, models), item.location]
    .filter(Boolean)
    .join(" · ");
  return html`<li>
    <button type="button" class="printers-parts-row" @click=${() => open(item.id)}>
      <span class="printers-parts-item-label">
        <span class="printers-parts-name">${item.name}</span>
        <span class="printers-parts-muted">${caption}</span>
      </span>
      <span class="printers-parts-row-count">${item.on_hand} <span class="printers-parts-row-count-label">on hand</span></span>
      ${needsReorder(item) ? html`<span class="printers-parts-reorder" data-reorder>Needs reorder</span>` : nothing}
      <span class="printers-parts-arrow" aria-hidden="true">›</span>
    </button>
  </li>`;
}

interface DetailActions {
  readonly author: (id: Part.ProfileId) => string;
  readonly disabled: boolean;
  readonly edit: () => void;
  readonly stock: () => void;
}

interface ItemScreen {
  readonly name: string;
  readonly read: ReadValue<ReadAnswer<Part.ItemDetail>> | undefined;
  readonly labels: InventoryLabels;
  readonly receipt: string | undefined;
  readonly back: () => void;
  readonly retry: () => void;
  readonly actions: (item: Part.Item, fresh: boolean) => DetailActions;
}

export function itemScreen({ name, read, labels, receipt, back, retry, actions }: ItemScreen) {
  const detail = readyData(read);
  const fresh = read?.status === "ready" && !read.refreshing;
  return html`${heading(name, { label: title, go: back, disabled: false })}
    ${readStatus(read, "item", retry)}
    ${detail ? itemDetail(detail, labels, fresh ? receipt : undefined, actions(detail.item, fresh)) : nothing}`;
}

function itemDetail(
  { item, history }: Part.ItemDetail,
  labels: InventoryLabels,
  receipt: string | undefined,
  actions: DetailActions,
) {
  return html`<div class="printers-parts-detail-layout">
    <div class="printers-parts-detail-main">
      ${receipt ? html`<p class="printers-parts-receipt" role="status" data-result="saved">${receipt}</p>` : nothing}
      <section class="printers-parts-card" aria-label="Stock">
        <h2 class="printers-parts-title">Stock</h2>
        ${needsReorder(item) ? html`<p class="printers-parts-badge" data-reorder>Needs reorder</p>` : nothing}
        <p class="printers-parts-stock-count"><strong class="printers-parts-stock-number">${item.on_hand}</strong><span>on hand</span></p>
        <div class="printers-parts-actions">
          <button type="button" data-action="secondary" ?disabled=${actions.disabled} @click=${actions.stock}>Change count</button>
          <button type="button" data-action="text" ?disabled=${actions.disabled} @click=${actions.edit}>Edit item</button>
        </div>
      </section>
      ${recentChanges(history, actions.author)}
    </div>
    ${details(item, labels)}
  </div>`;
}

function details(item: Part.Item, { models, categories }: InventoryLabels) {
  const rows = [
    ["Category", categoryName(item, categories) ?? "Not recorded"],
    ["Fits", item.compatibility.kind === "unknown" ? "Not recorded" : fitLabel(item.compatibility, models)],
    ["Shelf or bin", item.location ?? "Not recorded"],
    ...(item.part_number ? [["Part number", item.part_number]] : []),
    ["Unit", item.unit ?? "Each"],
    ...(item.last_paid ? [["Last paid", `${item.last_paid.currency} ${item.last_paid.amount}`]] : []),
    ...(item.seller ? [["Purchased from", item.seller]] : []),
    ["Reorder at", item.reorder_level === null ? "Not set" : `${item.reorder_level} or fewer`],
  ];
  return html`<section class="printers-parts-card" aria-label="Details">
    <h2 class="printers-parts-title">Details</h2>
    <dl class="printers-parts-facts">
      ${rows.map(([key, value]) => html`<dt class="printers-parts-fact-label">${key}</dt><dd class="printers-parts-fact-value">${value}</dd>`)}
    </dl>
  </section>`;
}

function movementLabel({ kind, previous_count, on_hand }: Part.Movement) {
  switch (kind) {
    case "opening":
      return `Added with ${on_hand}`;
    case "receipt":
      return `Received ${on_hand - previous_count} · ${on_hand} on hand`;
    case "use":
      return `Used ${previous_count - on_hand} · ${on_hand} left`;
    case "return":
      return `Returned ${on_hand - previous_count} · ${on_hand} on hand`;
    case "correction":
      return `Corrected from ${previous_count} to ${on_hand}`;
    default:
      return kind satisfies never;
  }
}

const logTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function recentChanges(history: readonly Part.Movement[], author: DetailActions["author"]) {
  return html`<section class="printers-parts-card" aria-label="Recent changes">
    <h2 class="printers-parts-title">Recent changes</h2>
    ${
      history.length
        ? html`<ol class="printers-parts-list" role="list">
            ${repeat(
              history,
              (move) => move.id,
              (move) => html`
              <li class="printers-parts-movement" data-movement=${move.kind}>
                <p>${movementLabel(move)}</p>
                <p class="printers-parts-muted">
                  <time datetime=${move.logged_at}>${logTime.format(new Date(move.logged_at))}</time> · <span>${author(move.author_id)}</span>
                </p>
                ${move.note ? html`<p class="printers-parts-note">${move.note}</p>` : nothing}
              </li>`,
            )}
          </ol>`
        : html`<p class="printers-parts-muted" role="status" data-result="empty_history">No stock changes recorded.</p>`
    }
  </section>`;
}
