import * as z from "zod/mini";
import type { ItemId } from "../../fleet-data/parts-wire";

export type OrderId = string;
export type ConfirmationId = string;
export type LineIndex = number;

const text = z.nullable(z.string());
const evidence = {
  index: z.int(),
  name: z.string(),
  variant: text,
  sku: text,
  quantity: z.int(),
  net_total: z.string(),
};

const actionable = z.object({
  ...evidence,
  kind: z.literal("review"),
  suggested_item: text,
  check_pack_count: z.boolean(),
});

const excluded = z.object({
  ...evidence,
  kind: z.literal("excluded"),
  reason: z.enum(["filament", "equipment", "fee"]),
});

const priorOrder = z.object({ id: z.string(), added_on: z.string() });
export const repeatRefusal = z.object({ code: z.literal("repeat_invoice"), repeat: priorOrder });
export const invoiceReview = z.object({
  vendor: z.string(),
  seller: z.string(),
  order_number: text,
  bought_on: text,
  currency: text,
  lines: z.array(z.discriminatedUnion("kind", [actionable, excluded])),
  repeat: z.nullable(priorOrder),
});
export const orderList = z.object({
  orders: z.array(
    z.object({
      id: z.string(),
      revision: z.int(),
      seller: z.string(),
      order_number: text,
      bought_on: text,
      lines: z.array(
        z.object({ index: z.int(), item_id: z.string(), name: z.string(), ordered: z.int(), received: z.int() }),
      ),
    }),
  ),
});

export type InvoiceLine = z.infer<typeof actionable>;
export type InvoiceReview = z.infer<typeof invoiceReview>;
export type PriorOrder = z.infer<typeof priorOrder>;
export type OrderList = z.infer<typeof orderList>;
export type Order = OrderList["orders"][number];

export type ItemChoice =
  { readonly kind: "existing"; readonly id: ItemId } | { readonly kind: "new"; readonly name: string };
export interface InvoiceSelection {
  readonly id: ConfirmationId;
  readonly repeat: OrderId | null;
  readonly lines: readonly {
    readonly index: LineIndex;
    readonly ordered: number;
    readonly arrived: number;
    readonly item: ItemChoice;
  }[];
}
export interface ReceiptSelection {
  readonly revision: number;
  readonly lines: readonly { readonly index: LineIndex; readonly quantity: number }[];
}
