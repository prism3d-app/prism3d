import type { ReadValue } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { type ReadAnswer, readyData } from "../../fleet-data/parts";
import type { InvoiceError } from "./invoice-api";
import {
  type ArrivalCounts,
  type ArrivalLine,
  type ArrivalMode,
  arrivalCount,
  type OrderNotice,
  outstanding,
  purchaseLines,
  type SelectedLine,
  toReceive,
} from "./invoice-draft";
import { action, countField, facts, feedback, invoicePage } from "./invoice-ui";
import type { LineIndex, Order, OrderList } from "./invoice-wire";
import { readStatus } from "./presentation";

const arrivalOptions: readonly { mode: ArrivalMode; title: string; description: string }[] = [
  { mode: "all", title: "All arrived", description: "Adds everything to on hand" },
  { mode: "some", title: "Some arrived", description: "Enter how many. The rest stay on order" },
  { mode: "none", title: "Still on order", description: "Nothing is added to on hand yet" },
];

export const orderName = (order: Order) => order.order_number ?? `Order from ${order.seller}`;

interface CountActions {
  readonly counts: ArrivalCounts;
  readonly edit: (index: LineIndex, text: string) => void;
}

function countRows(lines: readonly ArrivalLine[], actions: CountActions) {
  return html`<ul class="printers-parts-list" role="list">
    ${lines.map(
      (line) => html`<li class="printers-parts-invoice-entry" aria-label=${line.name}>
      <span>${line.name}</span>
      <span class="printers-parts-muted">${line.remaining} available to receive</span>
      ${countField(
        "Arrived now",
        actions.counts.get(line.index) ?? "0",
        arrivalCount(line, "some", actions.counts) === undefined,
        (value) => actions.edit(line.index, value),
      )}
    </li>`,
    )}
  </ul>`;
}

interface ArrivalActions extends CountActions {
  readonly mode: ArrivalMode | undefined;
  readonly choose: (mode: ArrivalMode) => void;
  readonly back: () => void;
  readonly cancel: () => void;
  readonly save: () => void;
}

export function purchaseArrivals(selected: readonly SelectedLine[], actions: ArrivalActions) {
  const { mode, counts } = actions;
  const lines = selected.map(({ index, name, ordered }) => ({ index, name, remaining: ordered }));
  const ready = purchaseLines(selected, mode, counts) !== undefined;
  const body = html`<section class="printers-parts-card">
    <h2 class="printers-parts-title">Choose what is true today</h2>
    <div class="printers-parts-invoice-stack" role="group" aria-label="What arrived">
      ${arrivalOptions.map(
        ({ mode: value, title, description }) => html`
        <button type="button" class="printers-parts-invoice-entry printers-parts-invoice-option"
          aria-label=${title} aria-pressed=${mode === value} @click=${() => actions.choose(value)}>
          <span>${title}</span><span class="printers-parts-muted">${description}</span>
        </button>`,
      )}
    </div>
    ${mode === "some" ? countRows(lines, actions) : nothing}
    <div class="printers-parts-actions">
      ${action("Confirm purchase", actions.save, "primary", !ready)}
      ${action("Cancel", actions.cancel)}
    </div>
  </section>`;
  const aside = html`<aside class="printers-parts-card">
    <h2 class="printers-parts-title">To add</h2>
    ${facts(lines.map(({ name, remaining }) => [name, remaining]))}
  </aside>`;
  return invoicePage("Have the parts arrived?", actions.back, body, { backLabel: "Review purchase", aside });
}

interface OrdersActions {
  readonly back: () => void;
  readonly retry: () => void;
  readonly receive: (order: Order) => void;
}

export function ordersPage(
  read: ReadValue<ReadAnswer<OrderList>> | undefined,
  notice: OrderNotice | undefined,
  actions: OrdersActions,
) {
  const orders = readyData(read)?.orders;
  const fresh = read?.status === "ready" && !read.refreshing && notice !== "stale";
  const body = html`
    ${notice === "saved" ? html`<p role="status">Receipt saved.</p>` : nothing}
    ${notice === "stale" ? feedback("stale", action("Reload orders", actions.retry)) : nothing}
    ${readStatus(read, "orders", actions.retry)}
    ${orders?.map((order) => orderCard(order, fresh, actions.receive)) ?? nothing}
    ${orders?.length === 0 ? html`<p class="printers-parts-card" role="status">No parts are on order.</p>` : nothing}`;
  return invoicePage("On order", actions.back, body);
}

function orderCard(order: Order, enabled: boolean, receive: OrdersActions["receive"]) {
  return html`<article class="printers-parts-card" aria-label=${orderName(order)}>
    <h2 class="printers-parts-title">${orderName(order)}</h2>
    <p class="printers-parts-muted">${order.seller}${order.bought_on ? ` · ${order.bought_on}` : nothing}</p>
    ${facts(outstanding(order).map(({ name, remaining }) => [name, `${remaining} on order`]))}
    <div class="printers-parts-actions">${action("Receive parts", () => receive(order), "secondary", !enabled)}</div>
  </article>`;
}

interface ReceiptActions extends CountActions {
  readonly back: () => void;
  readonly save: () => void;
}

export function orderReceipt(order: Order, actions: ReceiptActions) {
  const lines = outstanding(order);
  const ready = toReceive(lines, actions.counts) !== undefined;
  const body = html`<section class="printers-parts-card">
    <h2 class="printers-parts-title">${orderName(order)}</h2>
    ${countRows(lines, actions)}
    <div class="printers-parts-actions">
      ${action("Save receipt", actions.save, "primary", !ready)}
      ${action("Cancel", actions.back)}
    </div>
  </section>`;
  return invoicePage("Receive parts", actions.back, body, { backLabel: "On order" });
}

interface SavingActions {
  readonly retry: () => void;
  readonly back: () => void;
  readonly cancel: () => void;
}

export function savingPage(kind: "purchase" | "receipt", error: InvoiceError | undefined, actions: SavingActions) {
  const uncertain = error === "save_failed";
  const body = html`<section class="printers-parts-card">
    ${
      error
        ? feedback(error, uncertain ? action("Try again", actions.retry, "primary") : undefined)
        : html`<p role="status">Saving ${kind}…</p>`
    }
    ${
      error
        ? html`<div class="printers-parts-actions">
      ${error === "invalid_selection" ? action("Review selections", actions.back) : nothing}
      ${action("Cancel", actions.cancel)}
    </div>`
        : nothing
    }
  </section>`;
  return invoicePage(kind === "purchase" ? "Have the parts arrived?" : "Receive parts", actions.cancel, body, {
    backLabel: kind === "purchase" ? "Parts & supplies" : "On order",
    busy: !error,
  });
}
