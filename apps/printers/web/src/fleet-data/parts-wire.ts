import * as z from "zod/mini";

export type ItemId = string;
export type ProfileId = string;

// Match the inventory API's whole-number range.
export const MAX_COUNT = 2_147_483_647;
const count = z.int().check(z.minimum(0), z.maximum(MAX_COUNT));
const compatibility = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("unknown") }),
  z.object({ kind: z.literal("universal") }),
  z.object({ kind: z.literal("models"), models: z.array(z.string()) }),
]);
const details = z.object({
  name: z.string(),
  category: z.nullable(z.string()),
  unit: z.nullable(z.string()),
  part_number: z.nullable(z.string()),
  location: z.nullable(z.string()),
  seller: z.nullable(z.string()),
  reorder_level: z.nullable(count),
  compatibility,
  last_paid: z.nullable(z.object({ amount: z.string(), currency: z.string() })),
});
const item = z.extend(details, { id: z.string(), revision: z.int(), on_hand: count });
const model = z.object({ id: z.string(), name: z.string() });
const category = z.object({ id: z.string(), name: z.string() });
const movement = z.object({
  id: z.string(),
  kind: z.enum(["opening", "receipt", "use", "return", "correction"]),
  previous_count: count,
  on_hand: count,
  author_id: z.string(),
  logged_at: z.iso.datetime({ offset: true }),
  note: z.nullable(z.string()),
});

export const listSchema = z.object({ items: z.array(item), models: z.array(model), categories: z.array(category) });
export const detailSchema = z.object({ item, history: z.array(movement) });
export const createdSchema = z.object({ id: z.string() });

export type Details = z.infer<typeof details>;
export type Item = z.infer<typeof item>;
export type Model = z.infer<typeof model>;
export type Category = z.infer<typeof category>;
export type Movement = z.infer<typeof movement>;
export type StockKind = Exclude<Movement["kind"], "opening">;
export type Inventory = z.infer<typeof listSchema>;
export type ItemDetail = z.infer<typeof detailSchema>;
