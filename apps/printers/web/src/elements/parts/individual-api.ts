import type { Mutation, Resource } from "@prism3d/shared/runtime";
import * as z from "zod/mini";
import { owner, type ReadAnswer, readParts } from "../../fleet-data/parts";
import { fittedPartsKey } from "../../fleet-data/resources";

const path = "parts";
const listKey = ["individual-parts"] as const;
const detailKey = (id: string) => [...listKey, id] as const;
const detailPath = (id: string) => `${path}/${encodeURIComponent(id)}`;
const place = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("holding") }),
  z.object({ kind: z.literal("shelf"), name: z.string() }),
  z.object({ kind: z.literal("printer"), printer_id: z.string(), position: z.string() }),
  z.object({ kind: z.literal("retired") }),
]);
const fit = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("unknown") }),
  z.object({ kind: z.literal("universal") }),
  z.object({ kind: z.literal("models"), models: z.array(z.string()) }),
]);
const purchase = z.object({
  seller: z.nullable(z.string()),
  order_number: z.nullable(z.string()),
  bought_on: z.nullable(z.iso.date()),
  price: z.nullable(z.object({ currency: z.string(), amount: z.string() })),
});
const part = z.object({
  id: z.string(),
  revision: z.int(),
  place,
  worn: z.boolean(),
  details: z.object({
    name: z.string(),
    kind: z.enum(["nozzle", "plate", "hotend", "toolhead", "extruder", "material_system", "add_on", "other"]),
    code: z.nullable(z.string()),
    catalog_entry: z.nullable(z.string()),
    catalog_size: z.nullable(z.string()),
    added_on: z.nullable(z.iso.date()),
    fit,
    purchase: z.nullable(purchase),
  }),
});
const counter = z.nullable(z.int().check(z.nonnegative()));
const wear = z.object({
  print_ms: counter,
  prints: counter,
  planned_filament_mg: counter,
  planned_abrasive_filament_mm: counter,
});
const detail = z.object({
  part,
  wear,
  history: z.array(
    z.object({
      part_revision: z.int(),
      previous_place: z.nullable(place),
      destination: place,
      logged_at: z.iso.datetime({ offset: true }),
      actor: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("person"), profile_id: z.string() }),
        z.object({ kind: z.literal("printer"), printer_id: z.string() }),
        z.object({ kind: z.literal("factory"), printer_id: z.string(), catalog_version: z.string() }),
      ]),
      catalog_change: z.nullable(
        z.discriminatedUnion("kind", [
          z.object({
            kind: z.literal("linked"),
            catalog_entry: z.string(),
            catalog_size: z.nullable(z.string()),
          }),
          z.object({ kind: z.literal("unlinked") }),
        ]),
      ),
      wear_change: z.optional(
        z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("marked_worn") }),
          z.object({ kind: z.literal("corrected"), previous: wear, totals: wear }),
        ]),
      ),
    }),
  ),
});
const printerOption = z.object({ id: z.string(), name: z.string() });
const printers = z.array(printerOption);
const listedPart = z.extend(part, {
  return_shelf: z.nullable(z.string()),
  wear,
  fitted_source: z.optional(
    z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("person"), profile_id: z.string() }),
      z.object({ kind: z.literal("printer") }),
      z.object({ kind: z.literal("factory") }),
    ]),
  ),
});
const parts = z.array(listedPart);

export type Place = z.infer<typeof place>;
export type IndividualPart = z.infer<typeof part>;
export type PartKind = IndividualPart["details"]["kind"];
export type IndividualDetail = z.infer<typeof detail>;
export type PartWear = z.infer<typeof wear>;
export type ListedPart = z.infer<typeof listedPart>;
export type PartPurchase = z.infer<typeof purchase>;
export type PrinterOption = z.infer<typeof printerOption>;

export const individualParts: Resource<ReadAnswer<ListedPart[]>> = {
  owner,
  key: listKey,
  staleTime: 0,
  reportRefreshing: true,
  read: (context) => readParts(context, path, parts),
};

export function individualDetail(id: string): Resource<ReadAnswer<IndividualDetail>> {
  return {
    owner,
    staleTime: 0,
    reportRefreshing: true,
    key: detailKey(id),
    read: (context) => readParts(context, detailPath(id), detail),
  };
}

/** This visit needs names and destinations, not live printer readings or commands. */
export const partPrinters: Resource<ReadAnswer<PrinterOption[]>> = {
  owner,
  key: ["parts-printer-names"],
  staleTime: 0,
  reportRefreshing: true,
  read: (context) => readParts(context, "", printers),
};

type Replacement = Pick<IndividualPart, "id" | "revision">;
interface Move {
  readonly id: string;
  readonly revision: number;
  readonly destination: Place;
  readonly replacement?: Replacement;
}
export type MoveResult = "moved" | "changed" | "no_access" | "invalid" | "unconfirmed";

export const partRefusals: Readonly<Partial<Record<number, Exclude<MoveResult, "moved">>>> = {
  400: "invalid",
  401: "no_access",
  403: "no_access",
  404: "changed",
  409: "changed",
  422: "invalid",
};

type WearChange = { kind: "mark_worn" } | { kind: "correct"; expected: PartWear; totals: PartWear };
export type WearWrite = WearChange & { id: string; revision: number };
export type WearResult = "saved" | Exclude<MoveResult, "moved">;

export const changeWear: Mutation<WearWrite, WearResult> = {
  owner,
  transient: true,
  record: ({ id }) => detailKey(id),
  async write({ id, ...body }, { request }) {
    const response = await request(`${detailPath(id)}/wear`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return response.ok ? "saved" : (partRefusals[response.status] ?? "unconfirmed");
  },
  effects(result, { id }, cache) {
    if (result === "no_access") cache.replace(individualDetail(id), { status: "no_access" });
    else if (result !== "invalid") cache.invalidate(listKey);
  },
};

export const moveIndividualPart: Mutation<Move, MoveResult> = {
  owner,
  transient: true,
  record: ({ id }) => detailKey(id),
  async write({ id, ...body }, { request }) {
    const response = await request(`${detailPath(id)}/moves`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return response.ok ? "moved" : (partRefusals[response.status] ?? "unconfirmed");
  },
  effects(result, { id, replacement }, cache) {
    if (result === "no_access") {
      cache.replace(individualDetail(id), { status: "no_access" });
    } else if (result !== "invalid") {
      cache.invalidate(...(replacement ? [detailKey(replacement.id)] : []), listKey, fittedPartsKey);
    }
  },
};

export const partWritePath = { list: path, detail: detailPath, listKey, detailKey };
