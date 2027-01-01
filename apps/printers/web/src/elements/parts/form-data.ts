import { type Details, MAX_COUNT, type StockKind } from "../../fleet-data/parts-wire";

export const TEXT_LIMITS = {
  name: 160,
  unit: 40,
  part_number: 120,
  location: 160,
  seller: 160,
  note: 500,
};

export function wholeCount(text: string): number | undefined {
  const count = Number(text);
  return /^\d+$/.test(text) && count <= MAX_COUNT ? count : undefined;
}

export function fieldValue(form: FormData, field: string): string {
  const value = form.get(field);
  return typeof value === "string" ? value.trim() : "";
}

function optionalField(form: FormData, name: string) {
  return fieldValue(form, name) || null;
}

export function modelCompatibility(form: FormData): Details["compatibility"] | undefined {
  const mode = form.get("fits");
  if (mode === "universal") return { kind: "universal" };
  if (mode === "unknown") return { kind: "unknown" };
  const models = form.getAll("models").filter((entry) => typeof entry === "string");
  return models.length > 0 ? { kind: "models", models } : undefined;
}

function lastPaid(text: string): Details["last_paid"] | undefined {
  if (!text) return null;
  // Keep decimal text exact; never convert a price through floating point.
  const match = /^([A-Za-z]{3})\s+(\d+(?:\.\d{1,6})?)$/.exec(text);
  const currency = match?.[1];
  const amount = match?.[2];
  return currency && amount && amount.length <= 20 ? { currency: currency.toUpperCase(), amount } : undefined;
}

export type DetailsInput =
  | { readonly status: "ready"; readonly draft: Details }
  | { readonly status: "name_required" | "invalid_reorder" | "models_required" | "invalid_price" };

export function readDetails(form: FormData): DetailsInput {
  const name = fieldValue(form, "name");
  if (!name) return { status: "name_required" };
  const threshold = fieldValue(form, "reorder_level");
  const reorder = threshold ? wholeCount(threshold) : null;
  if (reorder === undefined) return { status: "invalid_reorder" };
  const compatibility = modelCompatibility(form);
  if (!compatibility) return { status: "models_required" };
  const price = lastPaid(fieldValue(form, "last_paid"));
  if (price === undefined) return { status: "invalid_price" };
  return {
    status: "ready",
    draft: {
      name,
      category: optionalField(form, "category"),
      unit: optionalField(form, "unit"),
      part_number: optionalField(form, "part_number"),
      location: optionalField(form, "location"),
      seller: optionalField(form, "seller"),
      reorder_level: reorder,
      compatibility,
      last_paid: price,
    },
  };
}

export const stockLabels = {
  use: { action: "Used", quantity: "How many were used" },
  receipt: { action: "Received", quantity: "How many were received" },
  return: { action: "Returned", quantity: "How many were returned" },
  correction: { action: "Correct", quantity: "New on-hand count" },
} satisfies Record<StockKind, { action: string; quantity: string }>;

export type StockPreview =
  | { readonly status: "ready"; readonly quantity: number; readonly count: number }
  | { readonly status: "empty" | "quantity" | "underflow" | "overflow" };

function stockCount(kind: StockKind, current: number, change: number) {
  if (kind === "correction") return change;
  return current + (kind === "use" ? -change : change);
}

export function previewStock(kind: StockKind, current: number, text: string): StockPreview {
  if (!text) return { status: "empty" };
  const quantity = wholeCount(text);
  if (quantity === undefined || (quantity === 0 && kind !== "correction")) return { status: "quantity" };
  const count = stockCount(kind, current, quantity);
  if (count < 0) return { status: "underflow" };
  if (count > MAX_COUNT) return { status: "overflow" };
  return { status: "ready", quantity, count };
}
