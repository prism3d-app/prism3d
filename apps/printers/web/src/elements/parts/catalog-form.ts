import type { CatalogPart } from "@prism3d/shared/hardware-catalog";
import { html, nothing, type TemplateResult } from "lit";
import { type CatalogReference, type CatalogWrite, maxPartQuantity } from "./catalog-api";
import { catalogKind, catalogPartName, choices, sizeKey, sizeName } from "./catalog-facts";
import type { IndividualPart, PartPurchase } from "./individual-api";

export function field(data: FormData, name: string) {
  return String(data.get(name) ?? "").trim();
}

function priceField(data: FormData): PartPurchase["price"] | undefined {
  const amount = field(data, "amount");
  const currency = field(data, "currency").toUpperCase();
  if (!amount && !currency) return null;
  return /^\d+(?:\.\d+)?$/.test(amount) && /^[A-Z]{3}$/.test(currency) ? { amount, currency } : undefined;
}

function purchaseFields(data: FormData): PartPurchase | null | undefined {
  const price = priceField(data);
  if (price === undefined) return undefined;
  const fields = {
    seller: field(data, "seller") || null,
    order_number: field(data, "order") || null,
    bought_on: field(data, "date") || null,
    price,
  };
  return Object.values(fields).some(Boolean) ? fields : null;
}

type Draft = CatalogWrite | { readonly error: string };

export function catalogDraft(entry: CatalogPart, data: FormData, existing?: IndividualPart): Draft {
  const selected = field(data, "size");
  const size = entry.sizes.find((choice) => sizeKey(choice) === selected);
  if (entry.sizes.length && !size) return { error: "Choose a catalog size." };
  const reference = { catalog_entry: entry.id, catalog_size: size ? selected : null };
  if (existing) return { kind: "link", id: existing.id, revision: existing.revision, reference };
  return addition(data, reference, catalogPartName(entry, size), catalogKind(entry));
}

function addition(
  data: FormData,
  reference: CatalogReference,
  name: string,
  kind: IndividualPart["details"]["kind"],
): Draft {
  const quantity = Number(field(data, "quantity"));
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > maxPartQuantity) {
    return { error: `Enter a whole number from 1 to ${maxPartQuantity}.` };
  }
  const purchase = purchaseFields(data);
  if (purchase === undefined) return { error: "Enter an amount and a three-letter currency, or leave both blank." };
  const shelf = field(data, "shelf");
  return {
    kind: "add",
    quantity,
    place: shelf ? { kind: "shelf", name: shelf } : { kind: "holding" },
    details: { ...reference, name, kind, purchase },
  };
}

export function catalogSizeInput(entry: CatalogPart) {
  if (!entry.sizes.length) return nothing;
  const [first, second] = entry.sizes;
  if (first && !second) {
    return html`<p>Size: <strong>${sizeName(first)}</strong></p><input type="hidden" name="size" value=${sizeKey(first)} />`;
  }
  return html`<label data-field>Size
    <select name="size" required>
      <option value="" selected disabled>Choose a size</option>
      ${choices(entry).map(({ id, name }) => html`<option value=${id}>${name}</option>`)}
    </select>
  </label>`;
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
      <label data-field>Paid for each (optional)<input name="amount" inputmode="decimal" maxlength="40" /></label>
      <label data-field>Currency (optional)<input name="currency" placeholder="EUR" maxlength="3" /></label>
    </div>
    <label data-field>Bought on (optional)<input name="date" type="date" /></label>
  `;
}

export function onCatalogSubmit(submit: (data: FormData) => void) {
  return (event: SubmitEvent) => {
    event.preventDefault();
    if (event.currentTarget instanceof HTMLFormElement) submit(new FormData(event.currentTarget));
  };
}

export function catalogFeedback(message: string | undefined): TemplateResult | typeof nothing {
  return message ? html`<p class="banner" role="alert" tabindex="-1" data-catalog-feedback>${message}</p>` : nothing;
}
