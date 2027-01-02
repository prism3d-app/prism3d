import type { Mutation } from "@prism3d/shared/runtime";
import * as z from "zod/mini";
import { owner } from "../../fleet-data/parts";
import {
  type IndividualPart,
  individualDetail,
  type MoveResult,
  type Place,
  partRefusals,
  partWritePath,
} from "./individual-api";

export const maxPartQuantity = 50;
export type CatalogReference = Pick<IndividualPart["details"], "catalog_entry" | "catalog_size">;

export type AddPart = {
  readonly kind: "add";
  readonly details: Pick<IndividualPart["details"], "name" | "kind" | "purchase"> &
    Partial<Pick<IndividualPart["details"], "catalog_entry" | "catalog_size" | "fit" | "added_on">>;
  readonly place: Place;
  readonly quantity: number;
};
type Link = {
  readonly kind: "link";
  readonly id: string;
  readonly revision: number;
  readonly reference: CatalogReference;
};
export type PartIntakeWrite = AddPart | Link;

export type PartIntakeFailure = Exclude<MoveResult, "moved">;
export type PartIntakeResult =
  { readonly status: "saved"; readonly ids: readonly string[] } | { readonly status: PartIntakeFailure };
const created = z.object({ ids: z.array(z.string()).check(z.minLength(1)) });
const { list, detail, listKey, detailKey } = partWritePath;

function requestBody(change: PartIntakeWrite) {
  if (change.kind === "link") {
    return {
      path: `${detail(change.id)}/catalog`,
      method: "PUT",
      body: { revision: change.revision, ...change.reference },
    };
  }
  return {
    path: list,
    method: "POST",
    body: { details: change.details, place: change.place, quantity: change.quantity },
  };
}

export const savePart: Mutation<PartIntakeWrite, PartIntakeResult> = {
  owner,
  transient: true,
  record: (change) => (change.kind === "link" ? detailKey(change.id) : listKey),
  async write(change, { request, signal }) {
    const { path, method, body } = requestBody(change);
    try {
      const response = await request(path, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) return { status: partRefusals[response.status] ?? "unconfirmed" };
      const ids = change.kind === "link" ? [change.id] : created.parse(await response.json()).ids;
      return { status: "saved", ids };
    } catch {
      signal.throwIfAborted();
      return { status: "unconfirmed" };
    }
  },
  effects(result, change, cache) {
    if (result.status === "no_access" && change.kind === "link") {
      cache.replace(individualDetail(change.id), { status: "no_access" });
    }
    if (result.status === "saved" || result.status === "changed" || result.status === "unconfirmed") {
      cache.invalidate(listKey);
    }
  },
};
