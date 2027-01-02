import type { DataOwner, ReadValue, RequestContext, Resource } from "@prism3d/shared/runtime";
import type * as z from "zod/mini";
import { type Inventory, listSchema } from "./parts-wire";

// Inventory uses explicit refreshes, not the fleet's printer event stream.
export const owner: DataOwner = { id: "printers" };
export const suppliesPath = "supplies";
export const inventoryKey = ["supplies"] as const;
export const detailsKey = ["supply-detail"] as const;

export type ReadAnswer<T> =
  { readonly status: "ready"; readonly data: T } | { readonly status: "no_access" | "missing" };

export function readyData<T>(read: ReadValue<ReadAnswer<T>> | undefined) {
  const data = read?.status === "ready" || read?.status === "failed" ? read.data : undefined;
  return data?.status === "ready" ? data.data : undefined;
}

export function freshParts<T>(read: ReadValue<ReadAnswer<T>> | undefined) {
  return read?.status === "ready" && !read.refreshing && read.data.status === "ready";
}

export async function readParts<T>(
  { request }: RequestContext,
  path: string,
  schema: z.ZodMiniType<T>,
): Promise<ReadAnswer<T>> {
  const response = await request(path);
  if (response.status === 401 || response.status === 403) return { status: "no_access" };
  if (response.status === 404) return { status: "missing" };
  if (!response.ok) throw new Error("Parts & supplies could not be read.");
  return { status: "ready", data: schema.parse(await response.json()) };
}

export const inventoryResource: Resource<ReadAnswer<Inventory>> = {
  owner,
  key: inventoryKey,
  staleTime: 0,
  read: (context) => readParts(context, suppliesPath, listSchema),
};
