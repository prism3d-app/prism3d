import { html, nothing } from "lit";
import { fieldValue } from "./form-data";
import type { PartPurchase } from "./individual-api";
import { type AddPart, maxPartQuantity, type PartIntakeWrite } from "./part-intake-api";

export type PartDraft = PartIntakeWrite | { readonly error: string };

function priceField(data: FormData): PartPurchase["price"] | undefined {
  const amount = fieldValue(data, "amount");
  const currency = fieldValue(data, "currency").toUpperCase();
  if (!amount && !currency) return null;
  return /^\d+(?:\.\d{1,6})?$/.test(amount) && amount.length <= 20 && /^[A-Z]{3}$/.test(currency)
    ? { amount, currency }
    : undefined;
}

function purchaseFields(data: FormData): PartPurchase | null | undefined {
  const price = priceField(data);
  if (price === undefined) return undefined;
  const fields = {
    seller: fieldValue(data, "seller") || null,
    order_number: fieldValue(data, "order") || null,
    bought_on: fieldValue(data, "date") || null,
    price,
  };
  return Object.values(fields).some(Boolean) ? fields : null;
}

export function addition(data: FormData, details: Omit<AddPart["details"], "purchase">): PartDraft {
  const quantity = Number(fieldValue(data, "quantity"));
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > maxPartQuantity) {
    return { error: `Enter a whole number from 1 to ${maxPartQuantity}.` };
  }
  const purchase = purchaseFields(data);
  if (purchase === undefined)
    return { error: "Enter a price with up to six decimals and a three-letter currency, or leave both blank." };
  const shelf = fieldValue(data, "shelf");
  return {
    kind: "add",
    quantity,
    place: shelf ? { kind: "shelf", name: shelf } : { kind: "holding" },
    details: { ...details, purchase },
  };
}

export function stockInputs(shelves: readonly string[]) {
  return html`
    <label data-field>How many
      <input name="quantity" type="number" min="1" max=${maxPartQuantity} step="1" value="1" required />
    </label>
    <p class="printers-parts-hint">Each one gets its own page and code. Everything below is optional.</p>
    <label data-field>Shelf or bin (optional)
      <input name="shelf" maxlength="160" list="part-catalog-shelves" placeholder="Holding" />
    </label>
    <datalist id="part-catalog-shelves">${shelves.map((name) => html`<option value=${name}></option>`)}</datalist>
    <label data-field>Purchased from (optional)<input name="seller" maxlength="160" /></label>
    <label data-field>Order number (optional)<input name="order" maxlength="160" /></label>
    <div class="printers-parts-catalog-price">
      <label data-field>Paid for each (optional)<input name="amount" inputmode="decimal" maxlength="20" /></label>
      <label data-field>Currency (optional)<input name="currency" placeholder="EUR" maxlength="3" /></label>
    </div>`;
}

export function onIntakeSubmit(submit: (data: FormData) => void) {
  return (event: SubmitEvent) => {
    event.preventDefault();
    if (event.currentTarget instanceof HTMLFormElement) submit(new FormData(event.currentTarget));
  };
}

export function intakeFeedback(message: string | undefined) {
  return message
    ? html`<p class="banner" role="alert" tabindex="-1" data-part-intake-feedback>${message}</p>`
    : nothing;
}
